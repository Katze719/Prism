import { invoke } from '@tauri-apps/api/core';
import { mapLimit } from './concurrency.ts';
import { epicMetadata } from './epics.ts';
import type { GitLabReader, RawIssue, SearchItem } from './gitlab.ts';
import { HttpError } from './gitlab.ts';
import type { Candidates } from './local-search-index.ts';
import { recentWeeks } from './metrics.ts';
import type { Filters, Issue, ManagementOverview, Page, Project, SearchFilters, SearchKind, SearchParent, WorkRef } from './model.ts';
import { normalizeSearchText, searchReference, searchTerms } from './search.ts';
import { filterSelection, type WorkspacePlanning } from './workspace-tools.ts';

const changeInterval = 120_000;
const idleInterval = 15 * 60_000;
const reconcileInterval = 7 * 24 * 60 * 60_000;
const scopeError = (error: unknown) => error instanceof HttpError && [403, 404].includes(error.status);
const parents = ['issue', 'merge_request'] as const;
const key = (project: number, parent: SearchParent) => project + ':' + parent;
const ids = (projects: Project[]) => projects.map(project => project.id);

type Window = { start: string; end: string };
type Scan = {
  updatedAt?: string;
  reconciledAt?: string;
  before?: string;
  after?: string;
  full?: boolean;
  next?: string;
  graph?: boolean;
  windows?: Window[];
  metadataVersion?: 1;
  backfill?: boolean;
};
type Checkpoint = { projectId: number; parent: SearchParent; scan: Scan };
type Job = { project: Project; parent: SearchParent; full: boolean };
type PendingNote = WorkRef & { stamp: string };
type Overview = Omit<ManagementOverview, 'projects' | 'sync'> & { labels: string[]; people?: ManagementOverview['workload'][number]['person'][] };


export class DesktopIndex {
  private readonly checkpoints = new Map<string, Scan>();
  private readonly loadedProjects = new Set<number>();
  private readonly verified = new Map<number, number>();
  private readonly loading = new Map<number, Promise<void>>();
  private readonly queued = new Map<string, Job>();
  private readonly activeJobs = new Map<string, Job>();
  private readonly projectsForNotes = new Set<number>();
  private readonly failed = new Map<string, number>();
  private priorities = new Set<number>();
  private searchPriorities = new Set<number>();
  private controller = new AbortController();
  private retryAt = 0;
  private wake?: ReturnType<typeof setTimeout>;
  private notes?: Promise<void>;
  private stopped = false;

  constructor(private readonly generation: number, private readonly reader: GitLabReader) {}

  stop() {
    this.stopped = true;
    this.controller.abort();
    clearTimeout(this.wake);
    this.queued.clear();
    this.activeJobs.clear();
    this.projectsForNotes.clear();
    this.checkpoints.clear();
    this.loadedProjects.clear();
    this.verified.clear();
  }

  prioritize(projects: Project[]) { this.priorities = new Set(ids(projects)); }
  prioritizeSearch(projects: Project[]) { this.searchPriorities = new Set(ids(projects)); }

  private query<T>(query: object) {
    this.controller.signal.throwIfAborted();
    return invoke<T>('prism_direct_index', { generation: this.generation, query });
  }

  private async restore(projects: Project[]) {
    const pending = ids(projects).filter(id => !this.loadedProjects.has(id) && !this.loading.has(id));
    if (pending.length) {
      const load = this.query<Checkpoint[]>({ action: 'checkpoints', projects: pending }).then(entries => {
        this.controller.signal.throwIfAborted();
        for (const { projectId, parent, scan } of entries) this.checkpoints.set(key(projectId, parent), scan);
        for (const id of pending) this.loadedProjects.add(id);
      }).finally(() => { for (const id of pending) this.loading.delete(id); });
      for (const id of pending) this.loading.set(id, load);
    }
    await Promise.all(new Set(ids(projects).flatMap(id => this.loading.get(id) ?? [])));
  }

  async schedule(projects: Project[], kinds: readonly SearchParent[] = parents, force = false, full = false) {
    await this.restore(projects);
    this.controller.signal.throwIfAborted();
    const now = Date.now();
    for (const project of projects) {
      if (kinds.includes('merge_request')) this.projectsForNotes.add(project.id);
      for (const parent of kinds) {
        const id = key(project.id, parent);
        if (this.activeJobs.has(id) && !full) continue;
        const scan = this.checkpoints.get(id);
        const interval = this.priorities.has(project.id) ? changeInterval : idleInterval;
        if (!force && !scan?.before && scan?.metadataVersion && scan.updatedAt && now - Date.parse(scan.updatedAt) < interval) continue;
        const queued = this.queued.get(id);
        this.queued.set(id, { project, parent, full: full || Boolean(queued?.full) });
      }
    }
    this.drain();
  }

  async search(projects: Project[], query: string, kind: SearchKind | undefined, offset: number, size: number, filters?: SearchFilters) {
    await this.restore(projects);
    const reference = searchReference(query);
    const scoped = ids(projects);
    const [result, notes] = await Promise.all([
      this.query<Candidates>({ action: 'search', projects: scoped, kind,
        reference: reference && [reference.parent, reference.iid], terms: searchTerms(query).slice(0, 32),
        phrase: normalizeSearchText(query), offset, size, filters }),
      this.query<PendingNote[]>({ action: 'pending_notes', projects: scoped }),
    ]);
    const indexed = projects.filter(project => parents.every(parent => {
      const scan = this.checkpoints.get(key(project.id, parent));
      return scan?.updatedAt && (!filters || scan.metadataVersion === 1 && !scan.backfill);
    })).length;
    const failed = projects.some(project => parents.some(parent => this.failed.has(key(project.id, parent))));
    return { ...result, indexed, syncing: notes.length > 0 || indexed < projects.length, commentsPending: notes.length > 0, failed };
  }

  async workspace(projects: Project[], filters: Filters & { state?: Issue['state'] }, page: number, plan?: WorkspacePlanning) {
    await this.restore(projects);
    const scoped = this.scope(projects, filters);
    const status = this.status(scoped);
    const { items, hasMore } = await this.query<Page<Issue>>({
      action: 'workspace', projects: ids(scoped), verified: this.verifiedIds(scoped), filters,
      plan: plan && { ...plan.filters, team: plan.filters.teams ? undefined : plan.filters.team,
        mode: plan.mode, completedSince: plan.completedSince, recent: plan.recent, lane: plan.lane, includeEpics: plan.mode !== 'all' },
      offset: (Math.max(1, page) - 1) * 25, size: 25,
    });
    return { page: { items, hasMore, total: null, partial: status.state !== 'ready' }, sync: status };
  }

  async overview(projects: Project[], filters: Filters) {
    await this.restore(projects);
    const scoped = this.scope(projects, filters);
    const sync = this.status(scoped);
    const weeks = recentWeeks();
    if (!sync.updatedAt) {
      return { projects, sync, counts: { open: 0, closed: 0, unassigned: 0, overdue: 0 },
        workload: [], milestones: [], labels: [], activity: weeks, medianDays: null };
    }
    const from = weeks[0].week;
    const today = new Date().toISOString().slice(0, 10);
    const value = await this.query<Overview>({ action: 'overview', projects: ids(scoped), verified: this.verifiedIds(scoped), filters, from, today });
    const byWeek = new Map(value.activity.map(week => [week.week, week]));
    return { ...value, projects, sync, activity: weeks.map(week => byWeek.get(week.week) ?? week) };
  }

  private scope(projects: Project[], filters: Filters) {
    const selected = filterSelection(filters.projects, filters.project);
    return selected.length ? projects.filter(project => selected.includes(project.id)) : projects;
  }

  private verifiedIds(projects: Project[]) {
    const now = Date.now();
    return ids(projects).filter(project => (this.verified.get(project) ?? 0) > now);
  }

  private status(projects: Project[]): ManagementOverview['sync'] {
    const completed = projects.flatMap(project => this.checkpoints.get(key(project.id, 'issue'))?.updatedAt ?? []);
    const syncing = projects.some(project => this.activeJobs.has(key(project.id, 'issue')) || this.queued.has(key(project.id, 'issue')));
    const failed = projects.some(project => this.failed.has(key(project.id, 'issue')));
    const state = completed.length < projects.length || !completed.length && syncing ? 'loading' : syncing || failed ? 'stale' : 'ready';
    const updatedAt = completed.reduce<string | null>((earliest, date) => !earliest || date < earliest ? date : earliest, null);
    return { state, updatedAt, indexed: true };
  }

  invalidate(ref: WorkRef, project?: Project) {
    this.verified.delete(ref.projectId);
    void this.query({ action: 'invalidate', project: ref.projectId, parent: ref.kind, iid: ref.iid }).catch(() => undefined);
    if (project) void this.schedule([project], [ref.kind], true).catch(() => undefined);
  }

  remove(ref: WorkRef, note?: number) {
    void this.query({ action: 'remove_record', project: ref.projectId, parent: ref.kind, iid: ref.iid, note }).catch(() => undefined);
  }

  private drain() {
    if (this.stopped) return;
    clearTimeout(this.wake);
    const now = Date.now();
    if (this.retryAt > now) {
      this.wake = setTimeout(() => this.drain(), this.retryAt - now);
      return;
    }

    while (this.activeJobs.size < 2) {
      let entry: [string, Job] | undefined;
      for (const candidate of this.queued) {
        const [id, job] = candidate;
        if (this.activeJobs.has(id) || (this.failed.get(id) ?? 0) > now) continue;
        if (this.searchPriorities.has(job.project.id)) { entry = candidate; break; }
        if (!entry || !this.priorities.has(entry[1].project.id) && this.priorities.has(job.project.id)) entry = candidate;
      }
      if (!entry) break;
      const [id, job] = entry;
      this.queued.delete(id);
      this.activeJobs.set(id, job);
      void this.step(job).then(done => {
        this.failed.delete(id);
        if (!done && !this.queued.has(id)) this.queued.set(id, { ...job, full: false });
      }).catch(error => {
        if (this.stopped) return;
        const delay = this.pause(error);
        this.failed.set(id, Date.now() + delay);
        if (!this.queued.has(id)) this.queued.set(id, job);
      }).finally(() => {
        this.activeJobs.delete(id);
        this.drain();
      });
    }

    if (this.activeJobs.size) return;
    if (this.queued.size) {
      const earliest = Math.min(...[...this.queued.keys()].map(id => this.failed.get(id) ?? now));
      this.wake = setTimeout(() => this.drain(), Math.max(1, earliest - now));
    }
    if (!this.notes && this.projectsForNotes.size) {
      this.notes = this.indexNotes().catch(error => {
        this.retryAt = Math.max(this.retryAt, Date.now() + this.pause(error));
        this.wake = setTimeout(() => this.drain(), Math.max(1, this.retryAt - Date.now()));
      }).finally(() => { this.notes = undefined; });
    }
  }

  private pause(error: unknown) {
    if (error instanceof HttpError && error.status === 429) {
      const rate = error as HttpError & { retryAfter?: number };
      const wait = (rate.retryAfter ?? 30) * 1000;
      this.retryAt = Math.max(this.retryAt, Date.now() + wait);
      return wait;
    }
    return 15_000;
  }

  private async step({ project, parent, full }: Job) {
    const id = key(project.id, parent);
    const previous = this.checkpoints.get(id);
    const now = Date.now();
    const backfill = previous?.metadataVersion !== 1 || previous.backfill;
    const reconcile = full || backfill || !previous?.reconciledAt || now - Date.parse(previous.reconciledAt) > reconcileInterval;
    const scan: Scan = previous?.metadataVersion && previous.before && !full ? previous : {
      ...previous, metadataVersion: 1, backfill, before: new Date(now).toISOString(), full: reconcile, next: undefined, graph: undefined, windows: undefined,
      after: !reconcile && previous?.updatedAt ? new Date(Date.parse(previous.updatedAt) - 60_000).toISOString() : undefined,
    };
    const before = scan.before!;
    const [window, ...remaining] = scan.windows ?? [];
    try {
      const batch = scan.graph ?
        await this.reader.indexMergeCursor(project, scan.after, before, scan.next) :
        (await this.reader.indexPages(project.id, parent, scan.after, before, scan.next, window).next()).value;
      if (!batch) throw new Error('GitLab returned an invalid index page.');
      const { items, next } = batch;
      if (next && next === scan.next) throw new HttpError(502, 'GitLab repeated an index cursor.');
      const done = !next && !remaining.length;
      const nextScan: Scan = done ?
        { updatedAt: before, reconciledAt: scan.full ? before : scan.reconciledAt, metadataVersion: 1 } :
        { ...scan, next, windows: scan.windows && (next ? scan.windows : remaining) };
      const docs = items.map(raw => this.document(project, parent, raw));
      await this.query({ action: 'batch', project: project.id, parent, docs, scan: nextScan,
        reconcile: done && scan.full ? before : undefined });
      this.checkpoints.set(id, nextScan);
      if (done && parent === 'issue') await this.verifyPrivate(project);
      return done;
    } catch (error) {
      if (scopeError(error)) {
        this.verified.delete(project.id);
        await this.query({ action: 'remove_scope', project: project.id, parent });
        const denied = { updatedAt: before, reconciledAt: before, metadataVersion: 1 } as const;
        await this.query({ action: 'batch', project: project.id, parent, docs: [], scan: denied });
        this.checkpoints.set(id, denied);
        return true;
      }
      if (!(error instanceof HttpError) || ![400, 413, 422].includes(error.status)) throw error;
      if (parent === 'merge_request' && !scan.graph && !window) {
        this.checkpoints.set(id, { ...scan, next: undefined, graph: true });
        return false;
      }
      const bounds = window ?? { start: '1970-01-01T00:00:00.000Z', end: before };
      const start = Date.parse(bounds.start);
      const end = Date.parse(bounds.end);
      if (end - start <= 1000) throw error;
      const middle = new Date(Math.floor((start + end) / 2)).toISOString();
      this.checkpoints.set(id, { ...scan, next: undefined, graph: false,
        windows: [{ start: bounds.start, end: middle }, { start: middle, end: bounds.end }, ...remaining] });
      return false;
    }
  }

  private document(project: Project, parent: SearchParent, raw: SearchItem) {
    const issueType = (raw as RawIssue).issue_type;
    const issue = parent === 'issue' && (!issueType || issueType === 'issue') ? this.reader.normalizeIssue(raw as RawIssue, project.name) : undefined;
    const title = normalizeSearchText(raw.title);
    const content = normalizeSearchText(raw.title + ' ' + (raw.description ?? ''));
    return { iid: raw.iid, kind: parent === 'issue' && epicMetadata(raw.description) ? 'epic' : parent, removed: Boolean(raw.moved_to_id),
      title, content, issue, metadata: { state: raw.state, author: raw.author?.id,
        assignees: (raw.assignees ?? (raw.assignee ? [raw.assignee] : [])).map(person => person.id), labels: raw.labels ?? [] },
      updated: raw.updated_at, noteCount: raw.user_notes_count ?? null };
  }

  private async verifyPrivate(project: Project) {
    let after = 0;
    for (;;) {
      const refs = await this.query<number[]>({ action: 'private_refs', project: project.id, after });
      if (!refs.length) break;
      const live = new Set<number>();
      for await (const batch of this.reader.projectIssues(project, { iids: refs })) {
        for (const { issue, moved } of batch) if (!moved) live.add(issue.iid);
      }
      const revoked = refs.filter(iid => !live.has(iid));
      if (revoked.length) await this.query({ action: 'remove_private', project: project.id, iids: revoked });
      after = refs.at(-1)!;
    }
    this.verified.set(project.id, Date.now() + idleInterval);
  }

  private async indexNotes() {
    while (!this.stopped && !this.activeJobs.size) {
      const projects = [...this.projectsForNotes];
      const pending = await this.query<PendingNote[]>({ action: 'pending_notes', projects });
      if (!pending.length) {
        for (const project of projects) this.projectsForNotes.delete(project);
        return;
      }
      await mapLimit(pending, 2, async ref => {
        const discussions = await this.reader.discussions(ref).catch(error => { if (scopeError(error)) return []; throw error; });
        const notes = discussions.flatMap(thread => thread.notes.filter(note => !note.system).map(note => ({
          noteId: note.id, thread: thread.id, author: note.author?.id, content: normalizeSearchText(note.body), updated: note.updatedAt,
        })));
        await this.query({ action: 'notes', project: ref.projectId, parent: ref.kind, iid: ref.iid, stamp: ref.stamp, notes });
      });
    }
  }
}
