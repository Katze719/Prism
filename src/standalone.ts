import { invoke } from '@tauri-apps/api/core';
import { DesktopActivity } from './desktop-activity.ts';
import type { FollowedIssueProjects } from './desktop-activity.ts';
import type { ActivitySnapshot } from './desktop-activity.ts';
import { mapLimit } from './concurrency.ts';
import { changeIssue, createDraftIssue } from './workspace-writes.ts';
import { filterSelection, matchesIssueSelections, matchesPlanning, singleSelection, type IssueChange, type IssueChangeResult, type IssueDraft, type WorkspaceData, type WorkspacePlanning } from './workspace-tools.ts';
import type { NotificationEdit } from './workspace-integrations.ts';
import { directCache, type DirectCache } from './direct-cache.ts';
import { DesktopIndex } from './desktop-index.ts';
import { DirectRequests } from './direct-requests.ts';
import { DirectWorkspace, type WorkspaceSnapshot } from './direct-workspace.ts';
import { summarizeEpic } from './epics.ts';
import { GitLabError, GitLabReader, HttpError } from './gitlab.ts';
import { LocalSearch, type SearchProjects, type SearchUpdates } from './local-search.ts';
import { summarize } from './metrics.ts';
import type { AutoMergeEdit } from './model.ts';
import type { CherryPickResult, CherryPickTarget, Dependency, Epic, EpicInput, Filters, Group, Issue, IssueDetail, IssueRef, ManagementOverview, MergeRequest, MergeRole, MergeState, Milestone, MilestoneEdit, MilestoneRef, Page, Person, PipelineSummary, Project, SearchFilters, SearchKind, TimelineItem, TimelineKind, Todo, Viewer, WorkEdit, WorkRef } from './model.ts';
import { canEditMetadata, isMention, issueKey, matchesTabQuery, pageOf, personalOverview, timeline, timelinePage, todoPage } from './model.ts';
import { Recent } from './recent.ts';

type DirectInfo = { gitlabUrl: string | null; persisted: boolean; writable: boolean; generation: number; oauth?: boolean; workspaceAi?: boolean };
type DirectResponse = { status: number; headers: [string, string][]; body: unknown; bytes?: number };
type Planning = { assigneeId: number | null; milestoneId: number | null; expectedUpdatedAt: string };
type Blocker = { source: IssueRef; target: IssueRef };
const denied = (error: unknown) => error instanceof GitLabError && [403, 404].includes(error.status);

const sameTime = (actual: string, expected: string) => {
  if (Date.parse(actual) !== Date.parse(expected)) throw new HttpError(409, 'This item changed in GitLab. Reload it before saving.');
};

function matches(issue: Issue, filters: Filters) {
  const q = filters.q?.trim().toLowerCase();
  return matchesIssueSelections(issue, filters) &&
    (!filters.label || issue.labels.includes(filters.label)) &&
    (!q || (/^#\d+$/.test(q) ? q === '#' + issue.iid : issue.title.toLowerCase().includes(q)));
}

export class DirectReader extends GitLabReader {
  private readonly identityCache = new Recent<Person>(60_000);
  private readonly issues = new Recent<Issue[]>(60_000);
  private readonly issuePreview = new Recent<Page<Issue>>(60_000);
  private readonly pipelines = new Recent<PipelineSummary | null>(30_000, 256);
  private readonly mergeList = new Recent<MergeRequest[]>(60_000);
  private readonly mergeListeners: Record<MergeState, Set<(items: MergeRequest[]) => void>> = {
    opened: new Set(), merged: new Set(), closed: new Set(),
  };
  private readonly todoLists = new Recent<Todo[]>(25_000);
  private readonly mentions = new Recent<Todo[]>(60_000);
  private readonly todoPages = new Recent<Page<Todo>>(25_000, 64);
  private activity?: DesktopActivity;
  private readonly groupList = new Recent<Group[]>(45_000);
  private readonly projectsList = new Recent<Project[]>(45_000);
  private readonly roadmap = new Recent<Epic[]>(120_000, 24);
  private readonly catalog = new Recent<Milestone[]>(60_000, 24);
  private readonly groupListeners = new Set<(groups: Group[]) => void>();
  private groupPreview?: { groups: Group[]; expires: number };
  private readonly projectListeners = new Set<(value: SearchProjects) => void>();
  private readonly groupProjectListeners = new Map<number, Set<(value: SearchProjects) => void>>();
  private readonly groupProjectPreviews = new Map<number, SearchProjects & { expires: number }>();
  private projectPreview?: SearchProjects & { expires: number };
  private projectDiscovery = 0;
  private warmTimer?: ReturnType<typeof setTimeout>;
  private readonly writes = new Map<string, Promise<unknown>>();
  private readonly requests = new DirectRequests();
  private readonly workspace: DirectWorkspace;
  private readonly searchIndex: LocalSearch;
  private readonly background: GitLabReader;
  private readonly index?: DesktopIndex;
  private nextRequest = 0;

  constructor(readonly info: DirectInfo, private readonly transport = invoke<DirectResponse>, private readonly cache?: DirectCache) {
    super(info.gitlabUrl!);
    const reader = this;
    this.background = new class extends GitLabReader {
      protected http<T>(url: URL, method?: string, body?: unknown) { return reader.request<T>(url, method, body, true); }
    }(this.base.href);
    if (transport === invoke && import.meta.env?.VITE_PRISM_DESKTOP_INDEX !== 'false') {
      this.index = new DesktopIndex(info.generation, this.background);
    }
    this.workspace = new DirectWorkspace(this.background, group => this.scope(group), cache);
    this.searchIndex = new LocalSearch(this, this.background, () => this.myProjects(), () => this.availableSearchProjects(), cache,
      signal => this.scopedReader(signal), this.index);
  }

  protected http<T>(url: URL, method?: string, body?: unknown) { return this.request<T>(url, method, body, false); }

  scopedReader(signal?: AbortSignal, background = false): GitLabReader {
    if (!signal) return background ? this.background : this;
    const reader = this;
    return new class extends GitLabReader {
      protected http<T>(url: URL, method?: string, body?: unknown) { return reader.request<T>(url, method, body, background, signal); }
    }(this.base.href);
  }

  private request<T>(url: URL, method = 'GET', body: unknown, background: boolean, signal?: AbortSignal) {
    return this.requests.run(async cancel => {
      const requestId = ++this.nextRequest;
      const generation = this.info.generation;
      const abort = () => { if (this.transport === invoke) void invoke('prism_direct_cancel_request', { generation, requestId }).catch(() => undefined); };
      cancel.addEventListener('abort', abort, { once: true });
      const started = performance.now();
      let response: DirectResponse;
      try { response = await this.transport('prism_direct_request', { url: url.href, method, body, generation, requestId }); }
      finally { cancel.removeEventListener('abort', abort); }
      cancel.throwIfAborted();
      if (typeof window !== 'undefined' && localStorage.getItem('prism-desktop-performance') === 'true') {
        const endpoint = url.pathname.replace(/\/\d+(?=\/|$)/g, '/:id');
        window.dispatchEvent(new CustomEvent('prism-desktop-request', { detail: {
          endpoint, method, status: response.status, bytes: response.bytes, elapsedMs: performance.now() - started, background,
        } }));
      }
      const headers = new Headers(response.headers);
      const retry = headers.get('retry-after');
      const wait = retry && (Number.isFinite(Number(retry)) ? Number(retry) : Math.ceil((Date.parse(retry) - Date.now()) / 1000));
      if (response.status === 401) this.identityCache.clear();
      if (response.status >= 400) throw new GitLabError(response.status, typeof wait === 'number' && Number.isFinite(wait) ? Math.max(1, wait) : undefined);
      if (response.status < 200 || response.status >= 300) throw new GitLabError(502);
      return { data: response.body as T, response: { headers } };
    }, background, method === 'GET' && body === undefined ? url.href : undefined, signal);
  }

  stop() {
    clearTimeout(this.warmTimer);
    this.groupListeners.clear(); this.projectListeners.clear(); this.groupProjectListeners.clear(); this.groupProjectPreviews.clear();
    for (const listeners of Object.values(this.mergeListeners)) listeners.clear();
    this.index?.stop(); this.searchIndex.stop(); this.workspace.stop(); this.activity?.stop(); this.requests.stop();
  }
  warmSearch() { this.warmTimer ??= setTimeout(() => this.searchIndex.start(), 4_000); }
  identity() { return this.identityCache.get('user', this.user); }

  private async activityForViewer() {
    if (this.activity) return this.activity;
    const { id } = await this.identity();
    return this.activity ??= new DesktopActivity(this.background, id, this.info.persisted ? this.cache : undefined);
  }

  async observeActivity(listener: (snapshot: ActivitySnapshot) => void, follows: FollowedIssueProjects) {
    return (await this.activityForViewer()).observe(listener, follows);
  }

  async refreshActivity() { await (await this.activityForViewer()).refresh(true); }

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

  private recache(project?: number) {
    this.issues.clear(); this.issuePreview.clear(); this.mergeList.clear(); this.workspace.invalidate(project); this.roadmap.clear();
  }

  refreshPersonal() { this.issues.clear(); this.issuePreview.clear(); this.mergeList.clear(); this.todoLists.clear(); this.todoPages.clear(); this.mentions.clear(); }

  async personal(refresh: boolean) {
    if (refresh) this.refreshPersonal();
    const [issues, todos, merges] = await Promise.all([this.assigned(), this.myTodos('pending'), this.myMerges()]);
    return personalOverview(issues, todos, merges);
  }

  assignedPreview() { return this.issuePreview.get('first', () => this.personalIssues({ page: 1, size: 10 })); }
  assigned() {
    return this.issues.get('assigned', async () => {
      const first = await this.assignedPreview();
      return first.hasMore ? this.personalIssues({ all: true }) : first.items;
    });
  }
  async myMerges(state: MergeState = 'opened', publish?: (items: MergeRequest[]) => void) {
    const listeners = this.mergeListeners[state];
    if (publish) listeners.add(publish);
    try {
      return await this.mergeList.get(state, async () => {
        const preview = state === 'opened' && this.transport === invoke ? this.personalMergePreview().catch(error => {
          if (error instanceof HttpError && [401, 429].includes(error.status)) throw error;
          return undefined;
        }) : undefined;
        if (preview) void preview.catch(() => undefined);
        return this.personalMerges((await this.identity()).username, state, preview,
          items => { for (const listener of listeners) listener(items); },
          this.transport === invoke ? this.background : this);
      });
    } finally { if (publish) listeners.delete(publish); }
  }
  myTodos(state: 'pending' | 'done') { return this.todoLists.get(state, () => super.todos(state)); }
  inbox(state: 'pending' | 'done', page: number) {
    return this.todoPages.get(state + ':' + page, () => this.todoPage(state, page));
  }
  async activityInbox(state: Todo['state'] | 'all', page: number, query: string) {
    const items = await (await this.activityForViewer()).items();
    return todoPage(items.filter(todo => state === 'all' || todo.state === state), page, false, query);
  }
  myMentions(state: 'pending' | 'done') {
    return this.mentions.get(state, async () => {
      const results = (await Promise.all(['mentioned', 'directly_addressed'].map(action => super.todos(state, action)))).flat().filter(isMention);
      return [...new Map(results.map(todo => [todo.id, todo])).values()].sort((a, b) => b.id - a.id);
    });
  }
  async personalTimeline(kind: TimelineKind, page: number, size = 25, query = ''): Promise<Page<TimelineItem>> {
    if (query) {
      const [issues, merges, todos] = await Promise.all([
        kind === 'activity' ? [] : this.assigned(),
        kind === 'upcoming' ? [] : this.myMerges(),
        kind === 'upcoming' ? [] : this.myTodos('pending'),
      ]);
      return timelinePage(timeline(issues, merges, todos), page, kind, query, size);
    }
    const [issues, merges] = await Promise.all([kind === 'activity' ? [] : this.assigned(), kind === 'upcoming' ? [] : this.myMerges()]);
    const upcoming = timeline(issues, [], []);
    if (kind === 'upcoming') return pageOf(upcoming, page, size);
    const needed = page * size + 1 - upcoming.length;
    if (needed <= 0) return { ...pageOf(upcoming, page, size), total: null };
    const todos: Todo[] = [];
    let more = true;
    for (let next = 1; more && todos.length < needed; next++) {
      const slice = await this.inbox('pending', next);
      todos.push(...slice.items);
      more = slice.hasMore;
    }
    const result = pageOf([...upcoming, ...timeline([], merges, todos)], page, size);
    return { ...result, total: more ? null : result.total, hasMore: more || result.hasMore };
  }
  myProjects() {
    return this.projectsList.get('membership', async () => {
      const discovery = ++this.projectDiscovery;
      const projects: Project[] = [];
      const publish = (complete: boolean) => {
        if (discovery !== this.projectDiscovery) return;
        this.projectPreview = { projects: complete ? projects : [...projects], complete, expires: Date.now() + this.projectsList.ttl };
        for (const listener of this.projectListeners) listener(this.projectPreview);
      };
      for await (const batch of this.background.searchProjectPages()) {
        projects.push(...batch);
        publish(false);
      }
      publish(true);
      return projects;
    });
  }

  private availableSearchProjects(): Promise<SearchProjects> {
    if (this.projectPreview && this.projectPreview.expires > Date.now()) return Promise.resolve(this.projectPreview);
    return new Promise((resolve, reject) => {
      this.projectListeners.add(resolve);
      void this.myProjects().then(projects => resolve({ projects, complete: true }), reject)
        .finally(() => this.projectListeners.delete(resolve));
    });
  }

  async groups(publish?: (groups: Group[]) => void) {
    if (publish) {
      this.groupListeners.add(publish);
      if (this.groupPreview && this.groupPreview.expires > Date.now()) publish(this.groupPreview.groups);
    }
    try {
      return await this.groupList.get('groups', async () => {
        const groups: Group[] = [];
        const allProjects = { id: 0, name: 'All my projects', path: '', owner: false, indexed: false };
        const pages = this.batches<{ id: number; name: string; full_path: string }>('groups', { all_available: false, min_access_level: 10 });
        for await (const batch of pages) {
          groups.push(...batch.map(group => ({ id: group.id, name: group.name, path: group.full_path, owner: false, indexed: false })));
          this.groupPreview = { groups: [...groups, allProjects], expires: Date.now() + this.groupList.ttl };
          for (const listener of this.groupListeners) listener(this.groupPreview.groups);
        }
        return this.groupPreview?.groups ?? [allProjects];
      });
    } finally { if (publish) this.groupListeners.delete(publish); }
  }

  private workspaceGroup(id: number) {
    const known = this.groupPreview && this.groupPreview.expires > Date.now() ? this.groupPreview.groups.find(group => group.id === id) : undefined;
    if (known) return Promise.resolve(known);
    return new Promise<Group | undefined>((resolve, reject) => {
      void this.groups(groups => {
        const found = groups.find(group => group.id === id);
        if (found) resolve(found);
      }).then(groups => resolve(groups.find(group => group.id === id)), reject);
    });
  }

  private async scope(id: number): Promise<Project[]> {
    if (id === 0) return this.myProjects();
    return this.projectsList.get('group:' + id + ':', async () => {
      const group = await this.workspaceGroup(id);
      if (!group) throw new HttpError(404, 'This GitLab group is unavailable.');
      const projects: Project[] = [];
      const publish = (complete: boolean) => {
        const value = { projects: complete ? projects : [...projects], complete, expires: Date.now() + this.projectsList.ttl };
        this.groupProjectPreviews.set(id, value);
        for (const listener of this.groupProjectListeners.get(id) ?? []) listener(value);
      };
      for await (const page of this.background.groupProjectPages(group)) {
        projects.push(...page);
        publish(false);
      }
      publish(true);
      return projects;
    });
  }

  async workspaceProjects(group: number, publish?: (projects: Project[]) => void) {
    if (!publish) return this.scope(group);
    const listener = ({ projects }: SearchProjects) => publish(projects);
    if (!group) {
      this.projectListeners.add(listener);
      if (this.projectPreview && this.projectPreview.expires > Date.now()) listener(this.projectPreview);
      try { return await this.myProjects(); }
      finally { this.projectListeners.delete(listener); }
    }
    const listeners = this.groupProjectListeners.get(group) ?? new Set();
    this.groupProjectListeners.set(group, listeners);
    listeners.add(listener);
    try {
      const current = this.groupProjectPreviews.get(group);
      if (current && current.expires > Date.now()) listener(current);
      return await this.scope(group);
    } finally {
      listeners.delete(listener);
      if (listeners.size === 0 && this.groupProjectListeners.get(group) === listeners) this.groupProjectListeners.delete(group);
    }
  }

  async previewManagementIssues(group: number, filters: Filters & { state?: Issue['state'] }, signal?: AbortSignal): Promise<Page<Issue>> {
    const live = this.scopedReader(signal);
    const project = singleSelection(filters.projects, filters.project);
    const assignee = singleSelection(filters.assignees, filters.assignee);
    const preview = live.managementPreview(group, project, filters.state, filters.q, assignee);
    const scope = group && !project ? this.workspaceGroup(group) : new Promise<Project[]>((resolve, reject) => {
      void this.workspaceProjects(group, projects => {
        if (project ? projects.some(item => item.id === project) : projects.length > 0) resolve(projects);
      }).then(resolve, reject);
    });
    const [response, authorized] = await Promise.all([preview, scope]);
    signal?.throwIfAborted();
    const byId = Array.isArray(authorized) ? new Map(authorized.map(project => [project.id, project.name])) : undefined;
    const items = response.items.flatMap(raw => {
      const path = this.projectFromUrl(raw.web_url, '/-/issues/') || this.projectFromUrl(raw.web_url, '/-/work_items/');
      const project = byId?.get(raw.project_id) ??
        (!Array.isArray(authorized) && authorized && path.startsWith(authorized.path + '/') ? path.split('/').at(-1) : undefined);
      if (!project || raw.moved_to_id) return [];
      const issue = this.normalizeIssue(raw, project);
      return !issue.epic && matches(issue, filters) ? [issue] : [];
    });
    return { items, total: null, hasMore: false, partial: true };
  }

  private async requireProject(group: number, projectId: number) {
    const projects = await this.scope(group);
    if (!projects.some(project => project.id === projectId)) throw new HttpError(404, 'This project is unavailable in the selected workspace.');
    return projects;
  }

  private overview({ issues, projects, updatedAt, stale }: WorkspaceSnapshot, filters: Filters): ManagementOverview {
    const matching = issues.filter(issue => !issue.epic && matches(issue, filters));
    const milestones = [...new Map(matching.flatMap(issue => issue.milestone ? [[issue.milestone.id, issue.milestone] as const] : [])).values()]
      .sort((a,b) => a.title.localeCompare(b.title));
    return { ...summarize(matching, milestones), projects, sync: { updatedAt, state: stale ? 'stale' : 'ready', indexed: false } };
  }

  async management(group: number, filters: Filters, refresh: boolean, publish?: (overview: ManagementOverview) => void) {
    if (refresh) {
      if (!group) { this.projectPreview = undefined; this.projectDiscovery++; }
      else this.groupProjectPreviews.delete(group);
      this.projectsList.clear(group ? 'group:' + group + ':' : 'membership');
      this.roadmap.clear(group + ':');
    }
    if (this.index) {
      const projects = await this.scope(group);
      this.searchIndex.prioritize(projects);
      const selected = filterSelection(filters.projects, filters.project);
      await this.index.schedule(selected.length ? projects.filter(project => selected.includes(project.id)) : projects, ['issue'], refresh);
      return this.index.overview(projects, filters);
    }
    const snapshot = await this.workspace.get(group, refresh, publish && (value => publish(this.overview(value, filters))));
    if (group) this.searchIndex.prioritize(snapshot.projects);
    return this.overview(snapshot, filters);
  }

  async managementIssues(group: number, filters: Filters & { state?: Issue['state'] }, page: number,
    publish?: (issues: Page<Issue>) => void, signal?: AbortSignal) {
    if (this.index) {
      const known = group ? this.groupProjectPreviews.get(group) : this.projectPreview;
      let localShown = false;
      const live = page === 1 && (!known?.complete || known.expires <= Date.now()) ?
        this.previewManagementIssues(group, filters, signal).then(value => {
          if (!localShown && value.items.length && !signal?.aborted) publish?.(value);
          return value;
        }).catch(() => undefined) : undefined;
      const projects = await this.scope(group);
      signal?.throwIfAborted();
      const selected = filterSelection(filters.projects, filters.project);
      await this.index.schedule(selected.length ? projects.filter(project => selected.includes(project.id)) : projects, ['issue']);
      const { page: result } = await this.index.workspace(projects, filters, page);
      localShown = result.items.length > 0 || !result.partial;
      if (localShown || page !== 1) return result;
      return await (live ?? this.previewManagementIssues(group, filters, signal)) ?? result;
    }
    const list = ({ issues }: WorkspaceSnapshot) => pageOf(issues.filter(issue => !issue.epic &&
      (!filters.state || issue.state === filters.state) && matches(issue, filters)), page);
    let newer = false;
    if (page === 1 && publish) void this.previewManagementIssues(group, filters, signal).then(value => {
      if (!newer && value.items.length && !signal?.aborted) publish(value);
    }).catch(() => undefined);
    try {
      return list(await this.workspace.get(group, false, publish && (value => {
        newer = true;
        publish(list(value));
      })));
    } finally { newer = true; }
  }

  async workbench(group: number, publish?: (value: WorkspaceData) => void, preview?: { signal?: AbortSignal }) {
    const data = ({ issues, projects, updatedAt, stale }: WorkspaceSnapshot): WorkspaceData => ({
      issues, projects, sync: { updatedAt, state: stale ? 'stale' : 'ready', indexed: false },
    });
    let snapshotShown = false;
    if (preview && publish) void this.previewManagementIssues(group, {}, preview.signal).then(result => {
      if (snapshotShown || preview.signal?.aborted || !result.items.length) return;
      const known = group ? this.groupProjectPreviews.get(group) : this.projectPreview;
      publish({ issues: result.items, projects: known?.projects ?? [], sync: { updatedAt: null, state: 'loading', indexed: false } });
    }).catch(() => undefined);
    try {
      return data(await this.workspace.get(group, false, publish && (value => {
        snapshotShown = true;
        publish(data(value));
      }), this));
    } finally { snapshotShown = true; }
  }

  async workbenchPage(group: number, page: number, plan: WorkspacePlanning, publish?: (value: WorkspaceData) => void, signal?: AbortSignal) {
    if (!this.index) return null;
    const selected = plan.filters;
    const states = filterSelection(selected.states, selected.state);
    const { project, projects, assignee, assignees, anyAssignee, milestone, milestones, q } = selected;
    const state = singleSelection(selected.states, selected.state);
    const filters = { project, projects, assignee, assignees, anyAssignee, milestone, milestones, state, q };
    const known = group ? this.groupProjectPreviews.get(group) : this.projectPreview;
    let localShown = false;
    const preview = async (): Promise<WorkspaceData | undefined> => {
      const liveState = state ?? (plan.lane === 'closed' || plan.mode === 'complete' ? 'closed' :
        plan.lane || plan.mode === 'assign' || plan.mode === 'milestone' || plan.mode === 'time' && !states.length ? 'opened' : undefined);
      const first = await this.previewManagementIssues(group, { ...filters, state: liveState }, signal);
      const issues = first.items.filter(issue => matchesPlanning(issue, plan));
      if (!issues.length) return undefined;
      const current = group ? this.groupProjectPreviews.get(group) : this.projectPreview;
      return { issues, page: { ...first, items: issues }, projects: current?.projects ?? [],
        sync: { updatedAt: null, state: 'loading', indexed: true } };
    };
    const early = page === 1 && (!known?.complete || known.expires <= Date.now()) ? preview().then(value => {
      if (!localShown && value && !signal?.aborted) publish?.(value);
      return value;
    }).catch(() => undefined) : undefined;
    const scopedProjects = await this.scope(group);
    signal?.throwIfAborted();
    this.index.prioritize(scopedProjects);
    await this.index.schedule(scopedProjects, ['issue']);
    const result = await this.index.workspace(scopedProjects, filters, page, plan);
    localShown = result.page.items.length > 0 || !result.page.partial;
    if (!localShown && page === 1) {
      const first = await (early ?? preview().catch(() => undefined));
      if (first) return { ...first, projects: scopedProjects };
    }
    return { ...result, projects: scopedProjects, issues: result.page.items };
  }

  async refreshWorkbench(group: number, full: boolean) {
    if (this.index) await this.index.schedule(await this.scope(group), ['issue'], true, full);
    else await this.workspace.get(group, true, undefined, this, full);
  }

  async projectWorkOptions(group: number, project: number) {
    await this.requireProject(group, project);
    return this.workOptions(project);
  }

  saveProjectNotification(project: number, edit: NotificationEdit) {
    return this.serialize(`notification:${project}`, () => this.editProjectNotification(project, edit));
  }

  async changeWorkspaceIssues(group: number, patches: IssueChange[]) {
    this.writeAccess();
    const projects = new Set((await this.scope(group)).map(project => project.id));
    const viewer = await this.identity();
    return mapLimit(patches, 4, async (patch): Promise<IssueChangeResult> => {
      const ref = { projectId: patch.projectId, iid: patch.iid };
      if (!projects.has(ref.projectId)) return { ref, applied: [], errors: [{ message: 'This issue is unavailable in this workspace.' }] };
      try {
        return await this.serialize('issue' + issueKey(ref), async () => {
          try { return await changeIssue(this, ref, patch, viewer.id); }
          finally { this.recache(ref.projectId); this.searchIndex.invalidate({ ...ref, kind: 'issue' }); }
        });
      } catch (error) {
        return { ref, applied: [], errors: [{ message: error instanceof HttpError ? error.message : 'GitLab did not confirm this change.' }] };
      }
    });
  }

  async createWorkspaceIssue(group: number, draft: IssueDraft, recoverOnly: boolean) {
    await this.requireProject(group, draft.projectId);
    return this.serialize(`draft:${draft.projectId}:${draft.id}`, async () => {
      const result = await createDraftIssue(this, draft, (await this.identity()).id, recoverOnly);
      this.recache(draft.projectId);
      this.searchIndex.invalidate({ ...result.issue, kind: 'issue' });
      return result;
    });
  }

  pipeline(ref: WorkRef, signal?: AbortSignal, background = false) {
    const result = this.pipelines.get(issueKey(ref), () => this.scopedReader(signal, background).mergePipeline(ref), !signal);
    return result.then(value => { signal?.throwIfAborted(); return value; });
  }

  async failedMerges(page: number, role: MergeRole | undefined, query: string, signal?: AbortSignal, publish?: (page: Page<MergeRequest>) => void) {
    const candidates = (await this.myMerges()).filter(item => item.projectId && (!role || item.roles.includes(role)) &&
      matchesTabQuery(query, item.title, item.project, '!' + item.iid));
    const matches: MergeRequest[] = [];
    let completed = 0;
    let partial = false;
    while (completed < candidates.length && matches.length <= page * 25) {
      signal?.throwIfAborted();
      const batch = candidates.slice(completed, completed + 12);
      const statuses = await mapLimit(batch, 3, async item => {
        signal?.throwIfAborted();
        try { return (await this.pipeline({ kind: 'merge_request', projectId: item.projectId!, iid: item.iid }, signal))?.status; }
        catch (error) {
          if (error instanceof HttpError && [403, 404].includes(error.status)) return undefined;
          throw error;
        }
      });
      signal?.throwIfAborted();
      matches.push(...batch.filter((_, index) => statuses[index] === 'failed'));
      completed += batch.length;
      partial = completed < candidates.length;
      const preview = pageOf(matches, page);
      if (partial && preview.items.length) publish?.({ ...preview, total: null, partial: true });
    }
    const result = pageOf(matches, page);
    return { ...result, total: partial ? null : result.total, hasMore: result.hasMore || partial };
  }

  async work(ref: WorkRef, checkRebase = true) {
    const work = await this.workDetail(ref, checkRebase && this.info.writable);
    return this.info.writable ? { ...work, ...await this.workPermissions(work) } : work;
  }

  cherryPickMerge(ref: WorkRef, target: CherryPickTarget) {
    this.writeAccess();
    return invoke<CherryPickResult>('prism_cherry_pick', { generation: this.info.generation, project: ref.projectId, iid: ref.iid, target });
  }

  startMergeRebase(ref: IssueRef) {
    return this.serialize('merge_request' + issueKey(ref), () => this.rebaseMerge(ref));
  }

  async checkMergeRebase(ref: IssueRef, signal?: AbortSignal) {
    const status = await this.scopedReader(signal).mergeRebaseStatus(ref);
    if (!status.inProgress) {
      this.pipelines.clear(issueKey(ref));
      this.mergeList.clear();
    }
    return status;
  }

  saveAutoMerge(ref: IssueRef, edit: AutoMergeEdit) {
    return this.serialize('merge_request' + issueKey(ref), async () => {
      const result = await this.editAutoMerge(ref, edit);
      this.mergeList.clear();
      if (result === 'merged') {
        this.pipelines.clear(issueKey(ref));
        this.searchIndex.invalidate({ ...ref, kind: 'merge_request' });
      }
      return result;
    });
  }

  async workEditOptions(ref: WorkRef) {
    if (!canEditMetadata(await this.work(ref, false))) throw new HttpError(403, 'Your GitLab role cannot edit this metadata.');
    return this.workOptions(ref.projectId);
  }

  saveWork(ref: WorkRef, patch: WorkEdit) {
    return this.serialize(ref.kind + issueKey(ref), async () => {
      const changed = await this.editWork(await this.work(ref, false), patch);
      this.recache(ref.projectId);
      this.searchIndex.invalidate(ref);
      return changed;
    });
  }

  async cloneIssue(ref: IssueRef, targetProjectId: number) {
    this.writeAccess();
    const issue = await super.cloneIssue(ref, targetProjectId);
    this.recache(issue.projectId);
    this.searchIndex.invalidate({ ...ref, kind: 'issue' });
    this.searchIndex.invalidate({ ...issue, kind: 'issue' });
    return issue;
  }

  async comment(ref: WorkRef, body: string, thread?: string) {
    this.writeAccess();
    await this.postComment(ref, body, thread);
    this.searchIndex.invalidate(ref);
  }

  async saveComment(ref: WorkRef, thread: string, note: number, body: string) {
    this.writeAccess();
    await this.editComment(ref, thread, note, body);
    this.searchIndex.invalidate(ref);
  }

  async milestone(ref: MilestoneRef) {
    const detail = await this.milestoneDetail(ref);
    return { ...detail, editable: this.info.writable && await this.canEditMilestone(ref, (await this.identity()).id) };
  }

  saveMilestone(ref: MilestoneRef, patch: MilestoneEdit) {
    return this.serialize('milestone:' + ref.namespace + ':' + ref.ownerId + ':' + ref.id, async () => {
      const current = await this.milestone(ref);
      if (!current.editable) throw new HttpError(403, 'Your GitLab role cannot edit this milestone.');
      sameTime(current.updatedAt, patch.expectedUpdatedAt);
      if (patch.startDate && patch.dueDate && patch.startDate > patch.dueDate) throw new HttpError(422, 'The due date must be on or after the start date.');
      const changed = await this.editMilestone(ref, patch, current.milestone.state);
      this.recache();
      this.catalog.clear();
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
      this.recache(ref.projectId);
      this.searchIndex.invalidate({ ...ref, kind: 'issue' });
      if ((changed.assignees[0]?.id ?? null) !== patch.assigneeId || (changed.milestone?.id ?? null) !== patch.milestoneId) {
        throw new HttpError(422, 'GitLab did not apply the selected planning values.');
      }
      return changed;
    });
  }

  epics(group: number, refresh = false) {
    if (refresh) this.roadmap.clear(group + ':');
    return this.roadmap.get(group + ':', async () => {
      const projects = await this.scope(group);
      const epics = group === 0 ? (await this.workspace.get(group)).issues.filter(issue => issue.epic) : await this.groupEpics(group, projects);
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
    this.recache(input.projectId);
    this.searchIndex.invalidate({ kind: 'issue', projectId: issue.projectId, iid: issue.iid });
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
    return 'prism:blockers:' + encodeURIComponent(this.base.href) + ':' + (await this.identity()).id + ':' + group;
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

  async search(q: string, kind: SearchKind | undefined, page: number, updates?: SearchUpdates, filters?: SearchFilters) {
    const projects = filters?.group ? await this.scope(filters.group) : undefined;
    return this.searchIndex.find(q, kind, page, updates, filters, projects);
  }
  refreshSearch() { return this.searchIndex.refresh(); }
}

let active: Promise<{ info: DirectInfo; reader?: DirectReader }> | undefined;
const connection = (info: DirectInfo) => ({ info, reader: info.gitlabUrl ? new DirectReader(info, invoke, directCache(info.generation)) : undefined });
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
  suspend: () => replace(),
  async viewer(): Promise<Viewer> {
    const { info, reader } = await getConnection();
    const value = { user: null, groups: [], personalToken: false, gitlabUrl: info.gitlabUrl,
      workspaceAI: info.workspaceAi, direct: { persisted: info.persisted, writable: info.writable, oauth: info.oauth } };
    if (!reader) return value;
    try {
      const user = await reader.identity();
      reader.warmSearch();
      return { ...value, user };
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
