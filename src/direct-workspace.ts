import { mapLimit } from './concurrency.ts';
import type { DirectCache } from './direct-cache.ts';
import { HttpError, type GitLabReader } from './gitlab.ts';
import { issueKey, type Issue, type Project } from './model.ts';

type StoredSnapshot = { issues: Issue[]; projectIds: number[]; updatedAt: string; reconciledAt: string };
type Entry = { loaded: Promise<void>; value?: StoredSnapshot; live: boolean; refresh?: Promise<StoredSnapshot>; dirty: boolean };
export type WorkspaceSnapshot = { issues: Issue[]; projects: Project[]; updatedAt: string; stale: boolean };

const refreshAfter = 120_000;
const reconcileAfter = 86_400_000;
const overlap = 60_000;
const denied = (error: unknown) => error instanceof HttpError && [403, 404].includes(error.status);

export class DirectWorkspace {
  private readonly entries = new Map<number, Entry>();
  private readonly cacheWork = new Map<number, Promise<void>>();
  private stopped = false;

  constructor(private readonly client: GitLabReader, private readonly scope: (group: number) => Promise<Project[]>,
    private readonly cache?: DirectCache) {}

  stop() { this.stopped = true; this.entries.clear(); }

  invalidate(project?: number) {
    for (const [group, entry] of this.entries) {
      if (project === undefined || group === 0 || !entry.value || entry.value.projectIds.includes(project)) entry.dirty = true;
    }
  }

  async get(group: number, force = false, publish?: (value: WorkspaceSnapshot) => void, foreground?: GitLabReader, full = false) {
    let projects: Project[];
    const entry = this.entry(group);
    try { [projects] = await Promise.all([this.scope(group), entry.loaded]); }
    catch (error) {
      if (denied(error)) this.clear(group, entry);
      throw error;
    }
    if (this.stopped) throw new Error('The GitLab connection changed.');
    const ids = new Set(projects.map(project => project.id));
    const previous = entry.value;
    const current = previous && previous.projectIds.length === ids.size && previous.projectIds.every(id => ids.has(id));
    const visible = (data: StoredSnapshot, stale: boolean, live: boolean): WorkspaceSnapshot => ({
      projects, updatedAt: data.updatedAt, stale,
      issues: live && data.projectIds.every(id => ids.has(id)) ? data.issues :
        data.issues.filter(issue => ids.has(issue.projectId) && (live || !issue.confidential)),
    });
    if (!force && !entry.dirty && entry.live && previous && current && Date.now() - Date.parse(previous.updatedAt) < refreshAfter) {
      return visible(previous, false, true);
    }

    if (previous) publish?.(visible(previous, true, false));
    if (full && entry.refresh) await entry.refresh.catch(() => undefined);
    if (!entry.refresh) {
      entry.dirty = false;
      const client = foreground && (force || !previous) ? foreground : this.client;
      entry.refresh = this.refresh(client, group, projects, full ? undefined : previous).then(snapshot => {
        if (!this.stopped && this.entries.get(group) === entry) {
          entry.value = snapshot;
          entry.live = true;
          this.queueCache(group, async cache => {
            if (!this.stopped && this.entries.get(group) === entry && entry.value === snapshot) {
              await cache.write('workspace', group, snapshot);
            }
          });
        }
        return snapshot;
      }).catch(error => {
        if (denied(error)) this.clear(group, entry);
        throw error;
      }).finally(() => { entry.refresh = undefined; });
    }
    const snapshot = await entry.refresh;
    if (this.stopped || this.entries.get(group) !== entry) throw new Error('The GitLab connection changed.');
    return visible(snapshot, false, true);
  }

  private entry(group: number) {
    const current = this.entries.get(group);
    if (current) return current;
    const entry: Entry = { loaded: Promise.resolve(), live: false, dirty: true };
    if (this.cache) entry.loaded = Promise.resolve(this.cacheWork.get(group))
      .then(() => this.cache!.read<StoredSnapshot>('workspace', group)).then(value => { entry.value = value; });
    if (this.entries.size >= 24) {
      const idle = [...this.entries].find(([, item]) => !item.refresh);
      if (idle) this.entries.delete(idle[0]);
    }
    this.entries.set(group, entry);
    return entry;
  }

  private clear(group: number, entry: Entry) {
    if (this.entries.get(group) === entry) {
      this.entries.delete(group);
      this.queueCache(group, cache => cache.remove('workspace', group));
    }
  }

  private queueCache(group: number, operation: (cache: DirectCache) => Promise<void>) {
    const cache = this.cache;
    if (!cache) return;
    // Let the synchronized snapshot reach the view before sending it to disk.
    const pending = Promise.resolve(this.cacheWork.get(group))
      .then(() => new Promise<void>(resolve => setTimeout(resolve, 0)))
      .then(() => operation(cache)).catch(() => undefined).finally(() => {
        if (this.cacheWork.get(group) === pending) this.cacheWork.delete(group);
      });
    this.cacheWork.set(group, pending);
  }

  private async refresh(client: GitLabReader, group: number, projects: Project[], previous: StoredSnapshot | undefined) {
    const now = Date.now();
    const before = new Date(now).toISOString();
    const allowed = new Set(projects.map(project => project.id));
    const existing = new Set(previous?.projectIds);
    const full = !previous || previous.issues.some(issue => issue.author === undefined) || now - Date.parse(previous.reconciledAt) >= reconcileAfter;
    const after = previous && !full ? new Date(Date.parse(previous.updatedAt) - overlap).toISOString() : undefined;
    const issues = new Map<string, Issue>();
    if (!full && previous) for (const issue of previous.issues) {
      if (allowed.has(issue.projectId) && !issue.confidential) issues.set(issueKey(issue), issue);
    }
    const collect = async (batches: ReturnType<GitLabReader['projectIssues']>) => {
      for await (const batch of batches) for (const { issue, moved } of batch) {
        const key = issueKey(issue);
        if (moved) issues.delete(key);
        else issues.set(key, issue);
      }
    };
    const newProjects = projects.filter(project => !existing.has(project.id));
    const scanProject = async (project: Project, updatedAfter?: string) => {
      try { await collect(client.projectIssues(project, { after: updatedAfter, before })); }
      catch (error) {
        if (!denied(error)) throw error;
        allowed.delete(project.id);
        for (const [key, issue] of issues) if (issue.projectId === project.id) issues.delete(key);
      }
    };
    if (group === 0) await mapLimit(projects, 4, project => scanProject(project, existing.has(project.id) ? after : undefined));
    else if (projects.length) {
      if (after) await mapLimit(newProjects, 4, project => scanProject(project));
      await collect(client.groupIssues(group, projects.filter(project => allowed.has(project.id)), after, before));
    }
    const confidential = new Map<number, number[]>();
    if (!full && previous) for (const issue of previous.issues) {
      if (!issue.confidential || !allowed.has(issue.projectId) || issues.has(issueKey(issue))) continue;
      const iids = confidential.get(issue.projectId) ?? [];
      iids.push(issue.iid);
      confidential.set(issue.projectId, iids);
    }
    await mapLimit(projects, 4, async project => {
      const iids = confidential.get(project.id) ?? [];
      try {
        for (let offset = 0; offset < iids.length; offset += 50) {
          await collect(client.projectIssues(project, { before, iids: iids.slice(offset, offset + 50) }));
        }
      } catch (error) { if (!denied(error)) throw error; }
    });
    return { issues: [...issues.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) ||
      a.projectId - b.projectId || a.iid - b.iid), projectIds: [...allowed], updatedAt: before,
      reconciledAt: full ? before : previous.reconciledAt };
  }
}
