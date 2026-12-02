import { performance } from 'node:perf_hooks';
import type { PoolClient } from 'pg';
import type { Dependency, Epic, EpicInput, Filters, Group, Issue, IssueRef, ManagementOverview, Page, Person, Project } from '../src/model.ts';
import { issueKey, pageOf } from '../src/model.ts';
import { summarizeEpic } from '../src/epics.ts';
import { Recent } from '../src/recent.ts';
import { mapLimit } from '../src/concurrency.ts';
import { changeIssue, createDraftIssue } from '../src/workspace-writes.ts';
import type { IssueDraft, IssueChange, IssueChangeResult } from '../src/workspace-tools.ts';
import { filterSelection } from '../src/workspace-tools.ts';
import { HttpError } from './config.ts';
import type { Config } from './config.ts';
import { GitLab, GitLabError, glKey } from './gitlab.ts';
import { random, Store, workspaceIndexVersion } from './store.ts';
import type { IndexPart } from './store.ts';

const minute = 60_000;
export const freshFor = 5 * minute;
const syncInterval = 75_000;
const accessLifetime = 30_000;
const missing = (error: unknown) => error instanceof GitLabError && [403, 404].includes(error.status);

type Scope = { group: Group; projects: Project[]; elevated: number[] };
type Job = { group: number; viewer: number; projects?: Project[]; force?: boolean; full?: boolean };
type Index = { scope: Scope; parts: IndexPart[]; sync: ManagementOverview['sync'] };
type Log = { warn: (details: object, message: string) => void; info: (details: object, message: string) => void };

export class Management {
  private readonly access = new Recent<Scope>(accessLifetime);
  private readonly groupList = new Recent<Group[]>(accessLifetime);
  private readonly metrics = new Recent<Omit<ManagementOverview, 'projects' | 'sync'>>(20_000, 350);
  private readonly issuePages = new Recent<Page<Issue>>(15_000, 600);
  private readonly epicLists = new Recent<Epic[]>(15_000);
  private readonly queue = new Map<string, Job>();
  private readonly running = new Set<string>();
  private readonly jobs = new Set<Promise<void>>();
  private readonly retryAt = new Map<string, number>();
  private readonly glqlFallback = new Map<string, number>();
  private activeShared = 0;
  private activePersonal = 0;
  private stopped = false;
  private timer?: NodeJS.Timeout;
  private cleanupTimer?: NodeJS.Timeout;

  constructor(readonly cfg: Config, readonly store: Store, readonly log: Log) {}

  async gitlab(viewer: number) {
    let grant = await this.store.grant(viewer);
    if (!grant) throw new HttpError(401, 'Sign in with GitLab to continue.');
    if (grant.expiresAt <= Date.now() + minute) {
      const client = new GitLab(this.cfg);
      try { grant = await this.store.rotateGrant(viewer, old => client.grant({ grant_type: 'refresh_token', refresh_token: old.refresh })); }
      catch (error) {
        if (error instanceof GitLabError && [400, 401, 403].includes(error.status)) throw new HttpError(401, 'GitLab authorization expired. Sign in again.');
        throw error;
      }
    }
    if (!grant) throw new HttpError(401, 'Sign in with GitLab to continue.');
    return new GitLab(this.cfg, { token: grant.access, kind: 'oauth' });
  }

  async groups(user: Person, client: GitLab) {
    return this.groupList.get(`${user.id}:`, async () => {
      const configured = this.cfg.groups;
      const indexed = await this.store.tokens('group', configured.map(item => item.id));
      const result = await mapLimit(configured, 4, async item => {
        try {
          const [group, owner] = await Promise.all([client.group(item.id), client.isOwner(item.id, user.id)]);
          return { ...group, owner, indexed: indexed.has(item.id) };
        } catch (error) { if (!missing(error)) throw error; return null; }
      });
      return result.filter((group): group is Group => group !== null);
    });
  }

  async scope(id: number, user: Person, gitlab: GitLab) {
    if (!this.cfg.groups.some(group => group.id === id)) throw new HttpError(404, 'This group is unavailable.');
    return this.access.get(`${id}:${user.id}`, async () => {
      const group = (await this.groups(user, gitlab)).find(item => item.id === id);
      if (!group) throw new HttpError(404, 'This group is unavailable.');
      const projects = await gitlab.projects(group);
      const elevated = await gitlab.fullAccessProjects(projects);
      return { group, projects, elevated };
    });
  }

  async owner(id: number, user: Person, gitlab: GitLab) {
    if (!this.cfg.groups.some(group => group.id === id) || !await gitlab.isOwner(id, user.id)) throw new HttpError(403, 'A GitLab group Owner can change synchronization settings.');
  }

  private invalidateIndex(id: number) { this.metrics.clear(`${id}:`); this.issuePages.clear(`${id}:`); }
  invalidateGroup(id: number) { this.access.clear(`${id}:`); this.groupList.clear(); this.invalidateIndex(id); this.epicLists.clear(`${id}:`); }
  invalidateViewer(id: number) { this.groupList.clear(`${id}:`); this.access.clear(); this.epicLists.clear(); }

  private async index(id: number, user: Person, gitlab: GitLab, force = false, full = false): Promise<Index> {
    const scope = await this.scope(id, user, gitlab);
    const shared = scope.group.indexed ? await this.store.status(id, 0) : undefined;
    const elevated = new Set(scope.elevated);
    const sharedProjects = new Set(shared?.projects ?? []);
    const sharedIds = scope.projects.filter(project => elevated.has(project.id) && sharedProjects.has(project.id)).map(project => project.id);
    const personalProjects = scope.group.indexed
      ? scope.projects.filter(project => !elevated.has(project.id) || (shared && !sharedProjects.has(project.id)))
      : scope.projects;
    const personal = personalProjects.length ? await this.store.status(id, user.id) : undefined;
    if (scope.group.indexed && (!shared || force || shared.dataVersion !== workspaceIndexVersion || Date.now() - Date.parse(shared.updatedAt) > syncInterval)) {
      this.enqueue({ group: id, viewer: 0, force, full });
    }
    const personalSet = new Set(personal?.projects ?? []);
    const revoked = new Set(personal?.elevated.filter(project => !elevated.has(project)));
    if (personalProjects.length && (force || !personal || personalProjects.some(project => !personalSet.has(project.id) || revoked.has(project.id)) ||
      personal.dataVersion !== workspaceIndexVersion || Date.now() - Date.parse(personal.updatedAt) > syncInterval)) {
      this.enqueue({ group: id, viewer: user.id, projects: personalProjects, force: force || revoked.size > 0, full });
    }
    const parts = [
      { viewer: 0, projectIds: sharedIds },
      { viewer: user.id, projectIds: personalProjects.filter(project => personalSet.has(project.id) && !revoked.has(project.id) &&
        personal && Date.now() - Date.parse(personal.updatedAt) <= freshFor).map(project => project.id) },
    ].filter(part => part.projectIds.length);
    const dates = [sharedIds.length ? shared?.updatedAt : undefined, personalProjects.length ? personal?.updatedAt : undefined]
      .filter((value): value is string => Boolean(value)).sort();
    const updatedAt = dates[0] ?? null;
    const partial = parts.reduce((sum, part) => sum + part.projectIds.length, 0) < scope.projects.length;
    const upgrading = Boolean((sharedIds.length && shared?.dataVersion !== workspaceIndexVersion) ||
      (personalProjects.length && personal && personal.dataVersion !== workspaceIndexVersion));
    return { scope, parts, sync: {
      updatedAt, indexed: scope.group.indexed,
      state: partial || upgrading || !updatedAt && scope.projects.length ? 'loading'
        : updatedAt && (Date.now() - Date.parse(updatedAt) > freshFor || shared?.lastError || personal?.lastError) ? 'stale' : 'ready',
    } };
  }

  async overview(id: number, user: Person, gitlab: GitLab, filters: Filters, force = false) {
    const { scope, parts, sync } = await this.index(id, user, gitlab, force);
    const key = this.indexKey(parts, sync, filters);
    const result = await this.metrics.get(`${id}:${key}`, () => this.store.overview(id, parts, filters));
    return { ...result, projects: scope.projects, sync };
  }

  async issues(id: number, user: Person, gitlab: GitLab, filters: Filters, state: 'opened' | 'closed' | undefined, page: number) {
    const { scope, parts, sync } = await this.index(id, user, gitlab);
    const projects = filterSelection(filters.projects, filters.project);
    if (projects.length && !scope.projects.some(project => projects.includes(project.id))) {
      return { ...pageOf<Issue>([], page), sync };
    }
    if (!parts.length && state === 'opened' && !Object.keys(filters).length) {
      const preview = page === 1 ? await this.glqlOpenPreview(scope, user, gitlab) : undefined;
      return { ...(preview ?? await gitlab.groupOpenPage(id, scope.projects, { page })), sync };
    }
    const key = this.indexKey(parts, sync, filters);
    const result = await this.issuePages.get(`${id}:${state ?? 'all'}:${page}:${key}`, () => this.store.issues(id, parts, filters, state, page));
    return { ...result, sync };
  }

  private indexKey(parts: IndexPart[], sync: Index['sync'], filters: Filters) {
    return JSON.stringify([parts.map(part => [part.viewer, [...part.projectIds].sort((a, b) => a - b)]), filters, sync.updatedAt]);
  }

  async refresh(id: number, user: Person, gitlab: GitLab, full = false) {
    this.epicLists.clear(`${id}:${user.id}:`);
    await this.index(id, user, gitlab, true, full);
  }

  async workspace(id: number, user: Person, gitlab: GitLab, page: number) {
    const { scope, parts, sync } = await this.index(id, user, gitlab);
    const data = await this.store.workspaceIssues(id, parts, page);
    return { ...data, projects: scope.projects, sync };
  }

  async changeWorkspaceIssues(id: number, user: Person, gitlab: GitLab, patches: IssueChange[]) {
    const scope = await this.scope(id, user, gitlab);
    const projects = new Set(scope.projects.map(project => project.id));
    const results = await mapLimit(patches, 4, async (patch): Promise<IssueChangeResult> => {
      const ref = { projectId: patch.projectId, iid: patch.iid };
      if (!projects.has(ref.projectId)) return { ref, applied: [], errors: [{ message: 'This issue is unavailable in this group.' }] };
      try {
        const result = await this.store.lock(`plan:${issueKey(ref)}`, () => changeIssue(gitlab, ref, patch, user.id));
        if (!result) throw new HttpError(409, 'This issue is being updated. Try again shortly.');
        if (result.issue && result.applied.length) {
          const shared = scope.group.indexed && scope.elevated.includes(ref.projectId);
          await this.store.amendIssue(id, user.id, result.issue, shared)
            .catch(() => this.log.warn({ group: id }, 'GitLab saved the issue. The group index will refresh.'));
        }
        return result;
      } catch (error) {
        return { ref, applied: [], errors: [{ message: error instanceof HttpError ? error.message : 'GitLab did not confirm this change.' }] };
      }
    });
    this.invalidateIndex(id);
    this.epicLists.clear(`${id}:`);
    return results;
  }

  async createWorkspaceIssue(id: number, user: Person, gitlab: GitLab, draft: IssueDraft, recoverOnly: boolean) {
    const scope = await this.scope(id, user, gitlab);
    if (!scope.projects.some(project => project.id === draft.projectId)) throw new HttpError(404, 'This project is unavailable in this group.');
    const result = await this.store.lock(`draft:${draft.projectId}:${draft.id}`, () => createDraftIssue(gitlab, draft, user.id, recoverOnly));
    if (!result) throw new HttpError(409, 'This draft is being submitted. Try again shortly.');
    const shared = scope.group.indexed && scope.elevated.includes(draft.projectId);
    await this.store.amendIssue(id, user.id, result.issue, shared)
      .catch(() => this.log.warn({ group: id }, 'GitLab saved the issue. The group index will refresh.'));
    this.invalidateIndex(id);
    this.epicLists.clear(`${id}:`);
    return result;
  }

  async milestoneCatalog(id: number, user: Person, gitlab: GitLab) {
    const { projects } = await this.scope(id, user, gitlab);
    const [group, perProject] = await Promise.all([
      gitlab.groupMilestones(id).catch(error => { if (!missing(error)) throw error; return []; }),
      mapLimit(projects, 4, async project => {
        try { return await gitlab.milestones(project.id); }
        catch (error) { if (!missing(error)) throw error; return []; }
      }),
    ]);
    return [...new Map([...group, ...perProject.flat()].map(item => [item.id, item])).values()]
      .sort((a, b) => Number(a.state === 'closed') - Number(b.state === 'closed') ||
        (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999') || a.title.localeCompare(b.title));
  }

  async project(id: number, ref: IssueRef, user: Person, gitlab: GitLab) {
    const scope = await this.scope(id, user, gitlab);
    const project = scope.projects.find(project => project.id === ref.projectId);
    if (!project) throw new HttpError(404, 'This issue is unavailable in this group.');
    return { scope, project };
  }

  async epics(id: number, user: Person, gitlab: GitLab) {
    const { projects } = await this.scope(id, user, gitlab);
    return this.epicLists.get(`${id}:${user.id}:${projects.map(project => project.id).join(',')}`, async () => {
      const issues = await gitlab.groupEpics(id, projects);
      const results = await mapLimit(issues, 5, async issue => {
        try { return summarizeEpic(issue, (await gitlab.epicMembers(issue, projects)).map(member => member.issue)); }
        catch (error) { if (!missing(error)) throw error; return null; }
      });
      return results.filter((epic): epic is Epic => epic !== null)
        .sort((a, b) => b.state.localeCompare(a.state) ||
          (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999') || a.title.localeCompare(b.title));
    });
  }

  async createEpic(id: number, input: EpicInput, user: Person, gitlab: GitLab) {
    const { projects } = await this.scope(id, user, gitlab);
    if (!projects.some(project => project.id === input.projectId)) throw new HttpError(404, 'This project is unavailable in this group.');
    const issue = await gitlab.createEpic(input);
    if (!issue.epic) throw new HttpError(502, 'GitLab did not save the epic metadata.');
    this.epicLists.clear(`${id}:`);
    return summarizeEpic(issue, []);
  }

  private async epicIssue(ref: IssueRef, gitlab: GitLab) {
    const issue = await gitlab.issue(ref);
    if (!issue.epic) throw new HttpError(404, 'This Prism epic is unavailable.');
    return issue;
  }

  async epic(id: number, ref: IssueRef, user: Person, gitlab: GitLab) {
    const { scope, project } = await this.project(id, ref, user, gitlab);
    const issue = await this.epicIssue(ref, gitlab);
    const [members, permission] = await Promise.all([gitlab.epicMembers(ref, scope.projects), gitlab.issuePermissions(project, ref.iid)]);
    const issues = members.map(item => item.issue);
    return { epic: summarizeEpic(issue, issues), issues, editable: Boolean(permission?.readIssue && permission.updateIssue) };
  }

  async setEpicMember(id: number, ref: IssueRef, target: IssueRef, user: Person, gitlab: GitLab, remove: boolean) {
    const { scope, project } = await this.project(id, ref, user, gitlab);
    if (!scope.projects.some(item => item.id === target.projectId)) throw new HttpError(404, 'This issue is unavailable in this group.');
    if (issueKey(ref) === issueKey(target)) throw new HttpError(422, 'An epic cannot contain itself.');
    await this.store.lock(`epic:${issueKey(ref)}`, async () => {
      const [, permission] = await Promise.all([this.epicIssue(ref, gitlab), gitlab.issuePermissions(project, ref.iid)]);
      if (!permission?.readIssue || !permission.updateIssue) throw new HttpError(403, 'Your GitLab role cannot edit this epic.');
      const member = async () => (await gitlab.epicMembers(ref, scope.projects)).find(item => issueKey(item.issue) === issueKey(target));
      const existing = await member();
      if (remove) {
        if (!existing) return;
        try { await gitlab.removeEpicMember(ref, existing.linkId); }
        catch (error) { if (!missing(error) || await member()) throw error; }
      } else {
        if (existing) return;
        if ((await gitlab.issue(target)).epic) throw new HttpError(422, 'Choose an issue to add to this epic.');
        try { await gitlab.addEpicMember(ref, target); }
        catch (error) {
          if (!(error instanceof GitLabError) || ![400, 409, 422].includes(error.status) || !await member()) throw error;
        }
      }
    });
    this.epicLists.clear(`${id}:`);
  }

  async detail(id: number, ref: IssueRef, user: Person, gitlab: GitLab) {
    const { project } = await this.project(id, ref, user, gitlab);
    const [issue, permission] = await Promise.all([gitlab.issue(ref), gitlab.issuePermissions(project, ref.iid)]);
    const editable = Boolean(permission?.readIssue && permission.updateIssue && permission.adminIssue);
    if (!editable) return { issue, editable, assignees: [], milestones: [] };
    const [assignees, milestones] = await Promise.all([gitlab.assignees(ref.projectId), gitlab.milestones(ref.projectId)]);
    return { issue, editable, assignees, milestones };
  }

  async plan(id: number, ref: IssueRef, user: Person, gitlab: GitLab,
    patch: { assigneeId: number | null; milestoneId: number | null; expectedUpdatedAt: string }) {
    const { scope, project } = await this.project(id, ref, user, gitlab);
    const update = await this.store.lock(`plan:${issueKey(ref)}`, async () => {
      const [existing, permission] = await Promise.all([gitlab.issue(ref), gitlab.issuePermissions(project, ref.iid)]);
      if (!permission?.readIssue || !permission.updateIssue || !permission.adminIssue) throw new HttpError(403, 'Your GitLab role cannot edit this issue.');
      if (Date.parse(existing.updatedAt) !== Date.parse(patch.expectedUpdatedAt)) {
        throw new HttpError(409, 'This issue changed in GitLab. Its current values have been reloaded.');
      }
      const fields: Parameters<GitLab['updateIssue']>[1] = {};
      if ((existing.assignees[0]?.id ?? null) !== patch.assigneeId) {
        if (patch.assigneeId !== null && !(await gitlab.assignees(ref.projectId)).some(person => person.id === patch.assigneeId)) throw new HttpError(422, 'Choose an assignee with access to this project.');
        fields.assignee_ids = patch.assigneeId === null ? [] : [patch.assigneeId];
      }
      if ((existing.milestone?.id ?? null) !== patch.milestoneId) {
        if (patch.milestoneId !== null && !(await gitlab.milestones(ref.projectId)).some(milestone => milestone.id === patch.milestoneId)) throw new HttpError(422, 'Choose a milestone available to this project.');
        fields.milestone_id = patch.milestoneId ?? 0;
      }
      if (!Object.keys(fields).length) return existing;
      const confirmed = await gitlab.updateIssue(ref, fields);
      if ((fields.assignee_ids && (confirmed.assignees[0]?.id ?? null) !== patch.assigneeId) ||
        (fields.milestone_id !== undefined && (confirmed.milestone?.id ?? null) !== patch.milestoneId)) {
        throw new HttpError(422, 'GitLab did not apply the selected planning values. Reload the issue.');
      }
      try { await this.store.amendIssue(id, user.id, confirmed, scope.group.indexed); }
      catch { this.log.warn({ group: id }, 'GitLab saved planning values; the issue index will refresh.'); }
      return confirmed;
    });
    this.invalidateIndex(id);
    this.enqueue({ group: id, viewer: scope.group.indexed ? 0 : user.id });
    return update;
  }

  async dependencies(id: number, ref: IssueRef, user: Person, gitlab: GitLab): Promise<Dependency[]> {
    const { scope } = await this.project(id, ref, user, gitlab);
    await gitlab.issue(ref);
    const allowed = new Set(scope.projects.map(project => project.id));
    const [linked, local] = await Promise.all([gitlab.links(ref), this.store.blockers(id, ref)]);
    const relations = [
      ...linked.filter(edge => allowed.has(edge.issue.projectId)).map(edge => ({ ...edge, ref: edge.issue })),
      ...local.map(edge => issueKey(edge.source) === issueKey(ref)
        ? { ref: edge.target, kind: 'blocks' as const, local: true }
        : { ref: edge.source, kind: 'blocked_by' as const, local: true }),
    ];
    const visible = await mapLimit(relations.filter(edge => allowed.has(edge.ref.projectId)), 5, async edge => {
      try { return { issue: await gitlab.issue(edge.ref), kind: edge.kind, local: edge.local }; }
      catch (error) { if (!missing(error)) throw error; return null; }
    });
    return visible.filter((edge): edge is Dependency => edge !== null);
  }

  async setDependency(id: number, source: IssueRef, target: IssueRef, user: Person, gitlab: GitLab, remove: boolean) {
    const [a, b] = await Promise.all([this.project(id, source, user, gitlab), this.project(id, target, user, gitlab)]);
    const permissions = await Promise.all([gitlab.issuePermissions(a.project, source.iid), gitlab.issuePermissions(b.project, target.iid)]);
    if (!permissions.every(permission => permission?.readIssue && permission.updateIssue)) {
      throw new HttpError(403, 'You need permission to edit both issues.');
    }
    await this.store.setBlocker(id, source, target, remove);
  }

  async putPersonalToken(user: Person, token: string) {
    const gitlab = new GitLab(this.cfg, { kind: 'private', token });
    const [profile, info] = await Promise.all([gitlab.user(), gitlab.tokenInfo()]);
    if (profile.id !== user.id || !info.active || info.revoked || info.scopes.length !== 1 || !info.scopes.includes('read_api')) {
      throw new HttpError(422, 'Use an active read_api-only personal token for the signed-in account.');
    }
    await this.store.removeToken('personal', user.id);
    await this.store.putToken('personal', user.id, token);
  }

  async putGroupToken(id: number, user: Person, oauth: GitLab, token: string, tokenId: number) {
    await this.owner(id, user, oauth);
    const gitlab = new GitLab(this.cfg, { kind: 'private', token });
    const [profile, info] = await Promise.all([gitlab.user(), oauth.groupToken(id, tokenId), gitlab.group(id)]);
    if (profile.id !== info.user_id || !info.active || info.revoked || info.access_level !== 15 || info.scopes.length !== 1 || !info.scopes.includes('read_api')) {
      throw new HttpError(422, 'Use an active group token for this group with the Planner role and only the read_api scope.');
    }
    await this.store.putToken('group', id, token);
    this.invalidateGroup(id);
    this.enqueue({ group: id, viewer: 0, force: true });
  }

  async removeGroupToken(id: number, user: Person, oauth: GitLab) {
    await this.owner(id, user, oauth);
    await this.store.removeToken('group', id);
    this.invalidateGroup(id);
    await this.store.clearIndex(id, 0);
  }

  async validateGlql(id: number, user: Person, oauth: GitLab, type: 'Issue' | 'MergeRequest') {
    const { group } = await this.scope(id, user, oauth);
    const token = await this.store.token('personal', user.id);
    const client = token ? new GitLab(this.cfg, { token, kind: 'private' }) : oauth;
    const measured = async <T>(operation: () => Promise<T>) => {
      const start = performance.now();
      const rows = await operation();
      return { rows, ms: Math.round(performance.now() - start) };
    };
    const rest = await measured(() => oauth.groupOpenRefs(id, type));
    try {
      const glql = await measured(() => client.glqlRefs(group.path, type));
      const keys = glql.rows.items.map(glKey).sort();
      const matches = keys.length === rest.rows.length && keys.every((key, index) => rest.rows[index] === key);
      const enabled = matches && glql.ms < .85 * rest.ms;
      await this.store.recordGlql(id, user.id, type, enabled);
      return { matches, enabled, count: rest.rows.length, restMs: rest.ms, glqlMs: glql.ms };
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      await this.store.recordGlql(id, user.id, type, false);
      return { matches: false, enabled: false, count: rest.rows.length, restMs: rest.ms, glqlMs: null };
    }
  }

  start() {
    const tick = async () => {
      if (this.stopped) return;
      try {
        const tokens = await this.store.tokens('group', this.cfg.groups.map(group => group.id));
        for (const group of tokens) {
          const status = await this.store.status(group, 0);
          if (!status || status.dataVersion !== workspaceIndexVersion || Date.now() - Date.parse(status.updatedAt) > syncInterval) this.enqueue({ group, viewer: 0 });
        }
      } catch { this.log.warn({}, 'Could not schedule group synchronization.'); }
    };
    this.timer = setInterval(() => void tick(), 25_000);
    this.cleanupTimer = setInterval(() => void this.store.cleanup().catch(() => this.log.warn({}, 'Could not clean up expired sessions.')), 30 * minute);
    void tick();
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.timer); clearInterval(this.cleanupTimer);
    this.queue.clear();
    await Promise.allSettled(this.jobs);
  }

  private enqueue(job: Job) {
    const key = `${job.group}:${job.viewer}`;
    if (this.stopped || !job.full && (this.running.has(key) || (this.retryAt.get(key) ?? 0) > Date.now())) return;
    this.queue.set(key, { ...job, force: job.force || this.queue.get(key)?.force, full: job.full || this.queue.get(key)?.full });
    this.drain();
  }

  private drain() {
    if (this.stopped) return;
    for (const [key, job] of this.queue) {
      if (this.running.has(key)) continue;
      if (job.viewer === 0 ? this.activeShared >= 2 : this.activePersonal >= 3) continue;
      this.queue.delete(key);
      this.running.add(key);
      if (job.viewer === 0) this.activeShared++; else this.activePersonal++;
      const work = this.sync(job).catch(error => {
        const delay = error instanceof GitLabError && error.retryAfter !== undefined ? error.retryAfter * 1000 : minute;
        this.retryAt.set(key, Date.now() + Math.max(15_000, delay));
        if (this.retryAt.size > 1000) for (const [entry, until] of this.retryAt) if (until <= Date.now()) this.retryAt.delete(entry);
        this.log.warn({ group: job.group, shared: job.viewer === 0, reason: error instanceof HttpError ? error.status : 'database' }, 'GitLab synchronization did not complete.');
      }).finally(() => {
        this.jobs.delete(work);
        this.running.delete(key);
        if (job.viewer === 0) this.activeShared--; else this.activePersonal--;
        this.drain();
      });
      this.jobs.add(work);
    }
  }

  private async sync(job: Job) {
    const { group: id, viewer } = job;
    await this.store.lock(`sync:${id}:${viewer}`, async client => {
      const before = new Date().toISOString();
      const previous = await this.store.status(id, viewer, client);
      if (!job.force && previous?.dataVersion === workspaceIndexVersion && Date.now() - Date.parse(previous.updatedAt) < syncInterval &&
        (!job.projects || job.projects.every(project => previous.projects.includes(project.id)))) return;
      const token = viewer === 0 ? await this.store.token('group', id) : undefined;
      if (viewer === 0 && !token) return;
      const gitlab = token ? new GitLab(this.cfg, { kind: 'private', token }) : await this.gitlab(viewer);
      const group = await gitlab.group(id);
      const visible = await gitlab.projects(group);
      const requested = job.projects ? new Set(job.projects.map(project => project.id)) : null;
      const projects = visible.filter(project => !requested || requested.has(project.id));
      const indexed = new Set(previous?.projects ?? []);
      const reconcile = Boolean(job.full) || previous?.dataVersion !== workspaceIndexVersion || !previous.reconciledAt ||
        Date.now() - Date.parse(previous.reconciledAt) > 6 * 60 * minute;
      try {
        const elevated = new Set(viewer === 0 ? projects.map(project => project.id) : await gitlab.fullAccessProjects(projects));
        const imports = projects.filter(project => reconcile || !indexed.has(project.id) || !elevated.has(project.id));
        await mapLimit(imports, this.cfg.syncConcurrency, project => this.fullSync(gitlab, id, viewer, project, before));
        if (previous && !reconcile) {
          const current = projects.filter(project => indexed.has(project.id) && elevated.has(project.id));
          const after = new Date(Date.parse(previous.updatedAt) - 2 * minute).toISOString();
          await this.deltaSync(client, gitlab, group, viewer, current, after, before);
        }
        await this.store.syncFinished(client, id, viewer, projects.map(project => project.id), [...elevated], before, reconcile);
        this.invalidateIndex(id);
        this.log.info({ group: id, shared: viewer === 0, projects: projects.length, elapsedMs: Date.now() - Date.parse(before) }, 'GitLab synchronization completed.');
      } catch (error) {
        await this.store.markSyncError(id, viewer, client);
        throw error;
      }
    }, false);
  }

  private async fullSync(gitlab: GitLab, group: number, viewer: number, project: Project, before: string) {
    const generation = random(12);
    for await (const batch of gitlab.projectIssues(project, { before })) {
      await this.store.writeIssues(this.store.pool, group, viewer, batch.filter(row => !row.moved).map(row => row.issue), generation);
    }
    await this.store.pruneProject(this.store.pool, group, viewer, project.id, generation, before);
  }

  private async deltaSync(client: PoolClient, gitlab: GitLab, group: Pick<Group, 'id' | 'path'>, viewer: number,
    projects: Project[], after: string, before: string) {
    if (!projects.length) return;
    // Direct project pagination guarantees coverage in nested namespaces and supports keysets.
    if (projects.length <= 24) {
      await mapLimit(projects, this.cfg.syncConcurrency, async project => {
        for await (const batch of gitlab.projectIssues(project, { after, before })) {
          await this.store.writeIssues(this.store.pool, group.id, viewer, batch.filter(row => !row.moved).map(row => row.issue));
          await this.store.removeMoved(this.store.pool, group.id, viewer, batch.filter(row => row.moved).map(row => row.issue), before);
        }
      });
      return;
    }
    for await (const batch of gitlab.groupIssues(group.id, projects, after, before)) {
      await this.store.writeIssues(client, group.id, viewer, batch.filter(row => !row.moved).map(row => row.issue));
      await this.store.removeMoved(client, group.id, viewer, batch.filter(row => row.moved).map(row => row.issue), before);
    }
  }

  private async glqlOpenPreview({ group, projects }: Scope, user: Person, oauth: GitLab) {
    const key = `${group.id}:${user.id}`;
    if (!this.cfg.glql || (this.glqlFallback.get(key) ?? 0) > Date.now() ||
      !await this.store.glqlEnabled(group.id, user.id, 'Issue')) return;
    try {
      const token = await this.store.token('personal', user.id);
      const gitlab = token ? new GitLab(this.cfg, { token, kind: 'private' }) : oauth;
      const page = await gitlab.glqlRefs(group.path, 'Issue', true);
      const byProject = new Map(projects.map(project => [project.path, project]));
      const byPath = new Map<string, number[]>();
      for (const ref of page.items) {
        if (!byProject.has(ref.path)) return;
        const list = byPath.get(ref.path) ?? [];
        list.push(ref.iid); byPath.set(ref.path, list);
      }
      const batches = await mapLimit([...byPath], 5, ([path, iids]) => oauth.matchedIssues(byProject.get(path)!, iids));
      const byId = new Map(batches.flat().map(issue => [issue.id, issue]));
      const items = page.items.flatMap(ref => byId.get(ref.id) ?? []);
      if (items.length === page.items.length && !items.some(issue => issue.epic)) return { items, total: page.total, hasMore: page.hasMore };
    } catch (error) {
      const delay = error instanceof GitLabError ? error.retryAfter ?? 180 : 180;
      this.glqlFallback.set(key, Date.now() + delay * 1000);
      this.log.warn({ group: group.id }, 'GLQL is unavailable; GitLab REST results are in use.');
    }
  }
}
