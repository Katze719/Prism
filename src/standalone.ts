import { invoke } from '@tauri-apps/api/core';
import { mapLimit } from './concurrency.ts';
import { summarizeEpic } from './epics.ts';
import { GitLabError, GitLabReader, HttpError } from './gitlab.ts';
import { LocalSearch } from './local-search.ts';
import { summarize } from './metrics.ts';
import type { Dependency, Epic, EpicInput, Filters, Group, Issue, IssueDetail, IssueRef, MergeRequest, Milestone, MilestoneEdit, MilestoneRef, Project, SearchKind, Todo, Viewer, WorkEdit, WorkRef } from './model.ts';
import { canEditMetadata, issueKey, pageOf, personalOverview } from './model.ts';
import { Recent } from './recent.ts';

type DirectInfo = { gitlabUrl: string | null; persisted: boolean; writable: boolean; generation: number; oauth?: boolean };
type DirectResponse = { status: number; headers: [string, string][]; body: unknown };
type Planning = { assigneeId: number | null; milestoneId: number | null; expectedUpdatedAt: string };
type Blocker = { source: IssueRef; target: IssueRef };
type Snapshot = { issues: Issue[]; projects: Project[]; updatedAt: string };
const denied = (error: unknown) => error instanceof GitLabError && [403, 404].includes(error.status);

const sameTime = (actual: string, expected: string) => {
  if (Date.parse(actual) !== Date.parse(expected)) throw new HttpError(409, 'This item changed in GitLab. Reload it before saving.');
};

function matches(issue: Issue, filters: Filters) {
  const q = filters.q?.trim().toLowerCase();
  return (!filters.project || filters.project === issue.projectId) &&
    (filters.assignee === undefined || (filters.assignee === 0 ? !issue.assignees.length : issue.assignees.some(person => person.id === filters.assignee))) &&
    (filters.milestone === undefined || (issue.milestone?.id ?? 0) === filters.milestone) &&
    (!filters.label || issue.labels.includes(filters.label)) &&
    (!q || (/^#\d+$/.test(q) ? q === '#' + issue.iid : issue.title.toLowerCase().includes(q)));
}

export class DirectReader extends GitLabReader {
  private readonly issues = new Recent<Issue[]>(25_000);
  private readonly mergeList = new Recent<MergeRequest[]>(25_000);
  private readonly todoLists = new Recent<Todo[]>(25_000);
  private readonly groupList = new Recent<Group[]>(45_000);
  private readonly projectsList = new Recent<Project[]>(45_000);
  private readonly snapshots = new Recent<Snapshot>(75_000, 24);
  private readonly roadmap = new Recent<Epic[]>(15_000, 24);
  private readonly catalog = new Recent<Milestone[]>(60_000, 24);
  private readonly writes = new Map<string, Promise<unknown>>();
  private readonly searchIndex = new LocalSearch(this, () => this.myProjects());

  constructor(readonly info: DirectInfo, private readonly transport = invoke<DirectResponse>) {
    super(info.gitlabUrl!);
  }

  protected async http<T>(url: URL, method = 'GET', body?: unknown) {
    const response = await this.transport('prism_direct_request', { url: url.href, method, body, generation: this.info.generation });
    const headers = new Headers(response.headers);
    const retry = headers.get('retry-after');
    if (response.status >= 400) throw new GitLabError(response.status, retry && Number.isFinite(Number(retry)) ? Number(retry) : undefined);
    if (response.status < 200 || response.status >= 300) throw new GitLabError(502);
    return { data: response.body as T, response: { headers } };
  }

  stop() { this.searchIndex.stop(); }

  private writeAccess() {
    if (!this.info.writable) throw new HttpError(403, 'Connect with GitLab API write access to make changes.');
  }

  private async serialize<T>(key: string, action: () => Promise<T>) {
    this.writeAccess();
    const previous = this.writes.get(key) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(action);
    this.writes.set(key, current);
    try { return await current; }
    finally { if (this.writes.get(key) === current) this.writes.delete(key); }
  }

  private recache() {
    this.issues.clear(); this.mergeList.clear(); this.snapshots.clear(); this.roadmap.clear(); this.catalog.clear();
  }

  async personal(refresh: boolean) {
    if (refresh) { this.recache(); this.todoLists.clear(); }
    const [issues, todos, merges] = await Promise.all([this.assigned(), this.myTodos('pending'), this.myMerges()]);
    return personalOverview(issues, todos, merges);
  }

  assigned() { return this.issues.get('assigned', () => this.personalIssues({ all: true })); }
  myMerges() { return this.mergeList.get('open', () => this.personalMerges()); }
  myTodos(state: 'pending' | 'done') { return this.todoLists.get(state, () => super.todos(state)); }
  personalPage(page: number, q: string) { return q ? this.personalIssues({ page, q }) : this.assigned().then(items => pageOf(items, page)); }

  myProjects() { return this.projectsList.get('membership', () => this.searchProjects()); }

  groups() {
    return this.groupList.get('groups', async () => {
      const groups = await this.all<{ id: number; name: string; full_path: string }>('groups', { all_available: false, min_access_level: 10 });
      return [...groups.map(group => ({ id: group.id, name: group.name, path: group.full_path, owner: false, indexed: false })),
        { id: 0, name: 'All my projects', path: '', owner: false, indexed: false }];
    });
  }

  private async scope(id: number): Promise<Project[]> {
    if (id === 0) return this.myProjects();
    const group = (await this.groups()).find(group => group.id === id);
    if (!group) throw new HttpError(404, 'This GitLab group is unavailable.');
    return this.projectsList.get('group:' + id, () => this.projects(group));
  }

  private async requireProject(group: number, projectId: number) {
    const projects = await this.scope(group);
    if (!projects.some(project => project.id === projectId)) throw new HttpError(404, 'This project is unavailable in the selected workspace.');
    return projects;
  }

  private snapshot(group: number) {
    return this.snapshots.get(String(group), async () => {
      const projects = await this.scope(group);
      const issues: Issue[] = [];
      const before = new Date().toISOString();
      const collect = async (batches: ReturnType<GitLabReader['projectIssues']>) => {
        for await (const batch of batches) issues.push(...batch.filter(row => !row.moved).map(row => row.issue));
      };
      if (group === 0) {
        await mapLimit(projects, 4, async project => {
          try { await collect(this.projectIssues(project, { before })); }
          catch (error) { if (!denied(error)) throw error; }
        });
      } else if (projects.length) await collect(this.groupIssues(group, projects, undefined, before));
      const distinct = [...new Map(issues.map(issue => [issueKey(issue), issue])).values()]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.projectId - b.projectId || a.iid - b.iid);
      return { projects, issues: distinct, updatedAt: before };
    });
  }

  async management(group: number, filters: Filters, refresh: boolean) {
    if (refresh) { this.recache(); this.projectsList.clear(); this.groupList.clear(); }
    const { issues, projects, updatedAt } = await this.snapshot(group);
    const matching = issues.filter(issue => !issue.epic && matches(issue, filters));
    const milestones = [...new Map(matching.flatMap(issue => issue.milestone ? [[issue.milestone.id, issue.milestone] as const] : [])).values()]
      .sort((a,b) => a.title.localeCompare(b.title));
    return { ...summarize(matching, milestones), projects, sync: { updatedAt, state: 'ready' as const, indexed: false } };
  }

  async managementIssues(group: number, filters: Filters & { state?: Issue['state'] }, page: number) {
    const { issues } = await this.snapshot(group);
    return pageOf(issues.filter(issue => !issue.epic && (!filters.state || issue.state === filters.state) && matches(issue, filters)), page);
  }

  async work(ref: WorkRef) {
    const work = await this.workDetail(ref);
    return this.info.writable ? { ...work, ...await this.workPermissions(work) } : work;
  }

  async workEditOptions(ref: WorkRef) {
    if (!canEditMetadata(await this.work(ref))) throw new HttpError(403, 'Your GitLab role cannot edit this metadata.');
    return this.workOptions(ref.projectId);
  }

  saveWork(ref: WorkRef, patch: WorkEdit) {
    return this.serialize(ref.kind + issueKey(ref), async () => {
      const changed = await this.editWork(await this.work(ref), patch);
      this.recache();
      this.searchIndex.invalidate(ref.projectId);
      return changed;
    });
  }

  async comment(ref: WorkRef, body: string, thread?: string) {
    this.writeAccess();
    await this.postComment(ref, body, thread);
    this.searchIndex.invalidate(ref.projectId);
  }

  async saveComment(ref: WorkRef, thread: string, note: number, body: string) {
    this.writeAccess();
    await this.editComment(ref, thread, note, body);
    this.searchIndex.invalidate(ref.projectId);
  }

  async milestone(ref: MilestoneRef) {
    const detail = await this.milestoneDetail(ref);
    return { ...detail, editable: this.info.writable && await this.canEditMilestone(ref, (await this.user()).id) };
  }

  saveMilestone(ref: MilestoneRef, patch: MilestoneEdit) {
    return this.serialize('milestone:' + ref.namespace + ':' + ref.ownerId + ':' + ref.id, async () => {
      const current = await this.milestone(ref);
      if (!current.editable) throw new HttpError(403, 'Your GitLab role cannot edit this milestone.');
      sameTime(current.updatedAt, patch.expectedUpdatedAt);
      if (patch.startDate && patch.dueDate && patch.startDate > patch.dueDate) throw new HttpError(422, 'The due date must be on or after the start date.');
      const changed = await this.editMilestone(ref, patch, current.milestone.state);
      this.recache();
      return { ...changed, editable: true };
    });
  }

  milestoneCatalog(group: number, refresh = false) {
    const key = `group:${group}:`;
    if (refresh) this.catalog.clear(key);
    return this.catalog.get(key, async () => {
      const projects = await this.scope(group);
      const [groupItems, projectItems] = await Promise.all([
        group === 0 ? [] : this.groupMilestones(group).catch(error => { if (!denied(error)) throw error; return []; }),
        mapLimit(projects, 4, async project => {
          try { return await this.milestones(project.id); }
          catch (error) { if (!denied(error)) throw error; return []; }
        }),
      ]);
      return [...new Map([...groupItems, ...projectItems.flat()].map(item => [item.id, item])).values()]
        .sort((a,b) => Number(a.state === 'closed') - Number(b.state === 'closed') ||
          (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999') || a.title.localeCompare(b.title));
    });
  }

  async detail(ref: IssueRef, group?: number): Promise<IssueDetail> {
    if (group !== undefined) await this.requireProject(group, ref.projectId);
    const issue = await this.issue(ref);
    const permissions = this.info.writable ? await this.work({ ...ref, kind: 'issue' }) : undefined;
    const editable = Boolean(permissions?.editable && permissions.canPlan);
    if (!editable) return { issue, editable, assignees: [], milestones: [] };
    const [assignees, milestones] = await Promise.all([this.assignees(ref.projectId), this.milestones(ref.projectId)]);
    return { issue, editable, assignees, milestones };
  }

  plan(group: number, ref: IssueRef, patch: Planning) {
    return this.serialize('issue' + issueKey(ref), async () => {
      const { issue, editable, assignees, milestones } = await this.detail(ref, group);
      if (!editable) throw new HttpError(403, 'Your GitLab role cannot edit this issue.');
      sameTime(issue.updatedAt, patch.expectedUpdatedAt);
      const fields: Parameters<GitLabReader['updateIssue']>[1] = {};
      if ((issue.assignees[0]?.id ?? null) !== patch.assigneeId) {
        if (patch.assigneeId !== null && !assignees.some(person => person.id === patch.assigneeId)) throw new HttpError(422, 'Choose a project assignee.');
        fields.assignee_ids = patch.assigneeId === null ? [] : [patch.assigneeId];
      }
      if ((issue.milestone?.id ?? null) !== patch.milestoneId) {
        if (patch.milestoneId !== null && !milestones.some(item => item.id === patch.milestoneId)) throw new HttpError(422, 'Choose a project milestone.');
        fields.milestone_id = patch.milestoneId ?? 0;
      }
      if (!Object.keys(fields).length) return issue;
      const changed = await this.updateIssue(ref, fields);
      this.recache();
      if ((changed.assignees[0]?.id ?? null) !== patch.assigneeId || (changed.milestone?.id ?? null) !== patch.milestoneId) {
        throw new HttpError(422, 'GitLab did not apply the selected planning values.');
      }
      return changed;
    });
  }

  epics(group: number) {
    return this.roadmap.get(String(group), async () => {
      const projects = await this.scope(group);
      const epics = group === 0 ? (await this.snapshot(group)).issues.filter(issue => issue.epic) : await this.groupEpics(group, projects);
      const summaries = await mapLimit(epics, 4, async issue => {
        try { return summarizeEpic(issue, (await this.epicMembers(issue, projects)).map(member => member.issue)); }
        catch (error) { if (!denied(error)) throw error; return null; }
      });
      return summaries.filter(epic => epic !== null).sort((a,b) => b.state.localeCompare(a.state) ||
        (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999') || a.title.localeCompare(b.title));
    });
  }

  private async epicIssue(ref: IssueRef) {
    const issue = await this.issue(ref);
    if (!issue.epic) throw new HttpError(404, 'This Prism epic is unavailable.');
    return issue;
  }

  async epic(group: number, ref: IssueRef) {
    const projects = await this.requireProject(group, ref.projectId);
    const issue = await this.epicIssue(ref);
    const [members, work] = await Promise.all([this.epicMembers(ref, projects), this.work({ ...ref, kind: 'issue' })]);
    const issues = members.map(member => member.issue);
    return { epic: summarizeEpic(issue, issues), issues, editable: work.editable };
  }

  async newEpic(group: number, input: EpicInput) {
    this.writeAccess();
    await this.requireProject(group, input.projectId);
    if (input.startDate && input.dueDate && input.startDate > input.dueDate) throw new HttpError(422, 'The due date must be on or after the start date.');
    const issue = await this.createEpic(input);
    if (!issue.epic) throw new HttpError(502, 'GitLab did not save the epic metadata.');
    this.recache();
    this.searchIndex.invalidate(input.projectId);
    return summarizeEpic(issue, []);
  }

  changeEpicMember(group: number, ref: IssueRef, target: IssueRef, remove: boolean) {
    return this.serialize('epic:' + issueKey(ref), async () => {
      const projects = await this.requireProject(group, ref.projectId);
      if (!projects.some(item => item.id === target.projectId)) throw new HttpError(404, 'This issue is unavailable in this workspace.');
      if (issueKey(ref) === issueKey(target)) throw new HttpError(422, 'An epic cannot contain itself.');
      await this.epicIssue(ref);
      const member = async () => (await this.epicMembers(ref, projects)).find(item => issueKey(item.issue) === issueKey(target));
      const existing = await member();
      if (remove && existing) {
        try { await this.removeEpicMember(ref, existing.linkId); }
        catch (error) { if (!denied(error) || await member()) throw error; }
      }
      if (!remove && !existing) {
        if ((await this.issue(target)).epic) throw new HttpError(422, 'Choose an issue to add to this epic.');
        try { await this.addEpicMember(ref, target); }
        catch (error) { if (!(error instanceof GitLabError) || ![400,409,422].includes(error.status) || !await member()) throw error; }
      }
      this.roadmap.clear();
    });
  }

  private async blockerKey(group: number) {
    return 'prism:blockers:' + encodeURIComponent(this.base.href) + ':' + (await this.user()).id + ':' + group;
  }

  private blockers(key: string): Blocker[] {
    try {
      const edges: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
      const valid = (value: IssueRef) => Number.isSafeInteger(value?.projectId) && value.projectId > 0 && Number.isSafeInteger(value.iid) && value.iid > 0;
      return Array.isArray(edges) ? edges.filter(edge => valid(edge?.source) && valid(edge?.target)) : [];
    } catch { throw new HttpError(507, 'Prism could not read blockers stored on this device.'); }
  }

  async dependencies(group: number, ref: IssueRef) {
    const projects = await this.requireProject(group, ref.projectId);
    await this.issue(ref);
    const allowed = new Set(projects.map(project => project.id));
    const [native, key] = await Promise.all([this.links(ref), this.blockerKey(group)]);
    const edges = this.blockers(key).flatMap<{ ref: IssueRef; kind: 'blocks' | 'blocked_by' }>(edge => issueKey(edge.source) === issueKey(ref) ? [{ ref: edge.target, kind: 'blocks' }] :
      issueKey(edge.target) === issueKey(ref) ? [{ ref: edge.source, kind: 'blocked_by' as const }] : []);
    const local = await mapLimit(edges.filter(edge => allowed.has(edge.ref.projectId)), 4, async (edge): Promise<Dependency | null> => {
      try { return { issue: await this.issue(edge.ref), kind: edge.kind, local: true }; }
      catch (error) { if (!denied(error)) throw error; return null; }
    });
    return [...native.filter(edge => allowed.has(edge.issue.projectId)), ...local.filter(edge => edge !== null)];
  }

  async setDependency(group: number, source: IssueRef, target: IssueRef, remove: boolean) {
    const projects = await this.requireProject(group, source.projectId);
    if (!projects.some(project => project.id === target.projectId)) throw new HttpError(404, 'This issue is unavailable in this workspace.');
    const [a, b, key] = await Promise.all([this.work({ ...source, kind: 'issue' }), this.work({ ...target, kind: 'issue' }), this.blockerKey(group)]);
    if (!a.editable || !b.editable) throw new HttpError(403, 'You need permission to edit both issues.');
    const first = issueKey(source), second = issueKey(target);
    const edges = this.blockers(key);
    const remaining = edges.filter(edge => issueKey(edge.source) !== first || issueKey(edge.target) !== second);
    if (!remove) {
      const pending = [second];
      const seen = new Set<string>();
      while (pending.length) {
        const next = pending.pop()!;
        if (next === first) throw new HttpError(409, 'This dependency would create a cycle.');
        if (seen.has(next)) continue;
        seen.add(next);
        for (const edge of remaining) if (issueKey(edge.source) === next) pending.push(issueKey(edge.target));
      }
      remaining.push({ source: { projectId: source.projectId, iid: source.iid }, target: { projectId: target.projectId, iid: target.iid } });
    }
    try { localStorage.setItem(key, JSON.stringify(remaining)); }
    catch { throw new HttpError(507, 'Prism could not save blockers on this device.'); }
  }

  async checkGlql(group: number, type: 'Issue' | 'MergeRequest') {
    const scope = (await this.groups()).find(item => item.id === group && group > 0);
    if (!scope) throw new HttpError(404, 'Choose a GitLab group to compare queries.');
    const start = performance.now();
    const rest = await this.groupOpenRefs(group, type);
    const restMs = Math.round(performance.now() - start);
    try {
      const before = performance.now();
      const query = await this.glqlRefs(scope.path, type);
      const refs = query.items.map(item => item.path + ':' + item.iid).sort();
      const glqlMs = Math.round(performance.now() - before);
      const matches = refs.length === rest.length && refs.every((ref, index) => ref === rest[index]);
      return { matches, enabled: false, count: rest.length, restMs, glqlMs };
    } catch (error) {
      if (!(error instanceof HttpError) || error.status === 401) throw error;
      return { matches: false, enabled: false, count: rest.length, restMs, glqlMs: null };
    }
  }

  search(q: string, kind: SearchKind | undefined, page: number) { return this.searchIndex.find(q, kind, page); }
  refreshSearch() { return this.searchIndex.refresh(); }
}

let active: Promise<{ info: DirectInfo; reader?: DirectReader }> | undefined;
const connection = (info: DirectInfo) => ({ info, reader: info.gitlabUrl ? new DirectReader(info) : undefined });
function getConnection() {
  active ??= invoke<DirectInfo>('prism_direct_info').then(connection).catch(error => { active = undefined; throw error; });
  return active;
}

async function reader() {
  const { reader } = await getConnection();
  if (!reader) throw new HttpError(401, 'Connect a GitLab account to continue.');
  return reader;
}

async function replace(info?: DirectInfo) {
  const previous = active;
  active = info ? Promise.resolve(connection(info)) : undefined;
  (await previous?.catch(() => undefined))?.reader?.stop();
}

export const standalone = {
  reader,
  async viewer(): Promise<Viewer> {
    const { info, reader } = await getConnection();
    const value = { user: null, groups: [], personalToken: false, gitlabUrl: info.gitlabUrl,
      direct: { persisted: info.persisted, writable: info.writable, oauth: info.oauth } };
    if (!reader) return value;
    try {
      const user = await reader.user();
      const groups = await reader.groups();
      return { ...value, user, groups };
    } catch (error) {
      if (error instanceof HttpError && [401, 403].includes(error.status)) {
        await replace(info);
        return value;
      }
      throw error;
    }
  },

  async connect(url: string, token: string) { await replace(await invoke<DirectInfo>('prism_direct_connect', { url, token })); },
  async connectOauth(url: string, clientId: string) { await replace(await invoke<DirectInfo>('prism_direct_oauth', { url, clientId })); },
  async cancelOauth() { await invoke('prism_direct_cancel_oauth'); },
  async logout() { await invoke('prism_direct_disconnect'); await replace(); },
};
