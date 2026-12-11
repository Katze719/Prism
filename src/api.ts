import type { AutoMergeEdit, AutoMergeResult, DiffPosition, MergeRebaseStatus } from './model.ts';
import type { CherryPickResult, CherryPickTarget, Dependency, Discussion, Epic, EpicDetail, EpicInput, Filters, Issue, IssueDetail, IssueRef, ManagementOverview, MergeRequest, Milestone, MilestoneDetail, MilestoneEdit, MilestoneItems, MilestoneRef, Page, PersonalOverview, Project, SearchFilters, SearchKind, SearchPage, Todo, UserProfile, Viewer, WorkDetail, WorkEdit, WorkOptions, WorkRef } from './model.ts';
import { issueKey, mergePage, pageOf, sortIssuesByDate, todoPage } from './model.ts';
import type { Group, IssueDateOrder, IssueStateFilter, MergeRole, MergeState } from './model.ts';
import type { SearchUpdates } from './local-search.ts';
import type { DirectReader } from './standalone.ts';
import type { ActivitySnapshot, FollowedIssueProjects } from './desktop-activity.ts';
import type { IssueChange, IssueChangeResult, IssueDraft, WorkspaceData, WorkspacePage, WorkspacePlanning } from './workspace-tools.ts';
import type { GanttSource, NotificationEdit, NotificationSnapshot, WorkspaceAIAction, WorkspaceAIInput } from './workspace-integrations.ts';
import { workspaceAIPrompt } from './workspace-integrations.ts';

export const desktop = '__TAURI_INTERNALS__' in window;
export type DesktopMode = 'direct' | 'server';
type DesktopInfo = { server: string | null };
let desktopMode: DesktopMode = 'direct';
const direct = () => desktop && desktopMode === 'direct';
export const desktopIndexEnabled = () => direct() && import.meta.env.VITE_PRISM_DESKTOP_INDEX !== 'false';
export const isDemo = !desktop && (import.meta.env.VITE_PRISM_DEMO === 'true' ||
  (import.meta.env.DEV && import.meta.env.MODE !== 'gitlab' && import.meta.env.VITE_PRISM_DEMO !== 'false'));

export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

type Update = { assigneeId: number | null; milestoneId: number | null; expectedUpdatedAt: string };

async function request<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  let status: number;
  let value: unknown;
  if (desktop) {
    if (direct()) throw new ApiError('This action needs a Prism server connection.', 403);
    const { invoke } = await import('@tauri-apps/api/core');
    const result = await invoke<{ status: number; body: unknown }>('prism_request', { path, method, body });
    status = result.status;
    value = result.body;
  } else {
    const response = await fetch(path, {
      method, credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    status = response.status;
    value = status === 204 ? undefined : await response.json();
  }
  signal?.throwIfAborted();
  if (status >= 400) {
    if (status === 401 && path !== '/api/viewer') window.dispatchEvent(new Event('prism-session-expired'));
    throw new ApiError((value as { message?: string })?.message ?? 'Prism could not complete the request.', status);
  }
  return value as T;
}

const params = (values: object) => {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined && value !== '' && (!Array.isArray(value) || value.length)) search.set(name, String(value));
  }
  const query = search.toString();
  return query ? `?${query}` : '';
};
const refPath = ({ projectId, iid }: IssueRef) => `${projectId}/${iid}`;
const workPath = (ref: WorkRef) => `/api/work/${ref.kind}/${refPath(ref)}`;
const milestonePath = (ref: MilestoneRef) => `/api/milestones/${ref.namespace}/${ref.ownerId}/${ref.id}`;
const sample = () => import('./demo.ts').then(module => module.demo);
const local = () => import('./standalone.ts').then(module => module.standalone);

async function directRead<T>(read: (client: DirectReader) => Promise<T>) {
  try { return await read(await (await local()).reader()); }
  catch (error) {
    if (!(error instanceof Error) || !('status' in error) || typeof error.status !== 'number') throw error;
    if (error.status === 401 && direct()) window.dispatchEvent(new Event('prism-session-expired'));
    throw new ApiError(error.message, error.status);
  }
}

async function collectIssuePages(load: (page: number) => Promise<Page<Issue> | Issue[]>, publish?: (issues: Issue[]) => void) {
  const records = new Map<string, Issue>();
  let more = true;
  for (let page = 1; more; page++) {
    const result = await load(page);
    if (Array.isArray(result)) return result;
    const first = !records.size && result.items.length > 0;
    for (const issue of result.items) records.set(issueKey(issue), issue);
    if (first && result.hasMore) publish?.([...records.values()]);
    more = result.hasMore;
  }
  return [...records.values()];
}

export const api = {
  desktopInfo: async () => (await import('@tauri-apps/api/core')).invoke<DesktopInfo>('prism_desktop_info'),
  prepareDirect: () => { void local().catch(() => undefined); },
  setDesktopMode: (mode: DesktopMode) => {
    if (desktopMode === 'direct' && mode === 'server') {
      void local().then(client => { if (desktopMode === 'server') return client.suspend(); }).catch(() => undefined);
    }
    desktopMode = mode;
  },
  connectDirect: async (url: string, token: string) => (await local()).connect(url, token),
  connectDirectOauth: async (url: string, clientId: string) => (await local()).connectOauth(url, clientId),
  cancelDirectOauth: async () => (await local()).cancelOauth(),
  viewer: async (): Promise<Viewer> => {
    if (!direct()) return isDemo ? (await sample()).viewer() : request('/api/viewer');
    return (await local()).viewer();
  },
  search: async (q: string, kind: SearchKind | undefined, page: number, updates?: SearchUpdates, filters?: SearchFilters) =>
    direct() ? directRead(client => client.search(q, kind, page, updates, filters)) :
      isDemo ? (await sample()).search(q, kind, page) : request<SearchPage>('/api/search' + params({ q, kind, page })),
  refreshSearch: () => direct() ? directRead(client => client.refreshSearch()) : request('/api/search/refresh', 'POST', {}),
  mergeActivity: (ref: WorkRef, signal?: AbortSignal, background = false) => directRead(client => client.scopedReader(signal, background).mergeActivity(ref)),
  mergeReplyBaseline: (ref: WorkRef) => directRead(client => client.mergeReplyBaseline(ref)),
  hasMergeReply: (ref: WorkRef, viewer: number, since: { id: number; createdAt: string } | null, signal?: AbortSignal) =>
    directRead(client => client.scopedReader(signal, true).hasMergeReply(ref, viewer, since)),
  pipeline: (ref: WorkRef, signal?: AbortSignal, background = false) => directRead(client => client.pipeline(ref, signal, background)),
  pipelineJobs: (project: number, pipeline: number, page: number, failed: boolean, signal?: AbortSignal) =>
    directRead(client => client.scopedReader(signal).pipelineJobs(project, pipeline, page, failed)),
  jobTrace: (project: number, job: number, signal?: AbortSignal) => directRead(client => client.scopedReader(signal).jobTrace(project, job)),
  mergeVersions: (ref: WorkRef, signal?: AbortSignal) => directRead(client => client.scopedReader(signal).mergeVersions(ref)),
  mergeDiffs: (ref: WorkRef, page: number, signal?: AbortSignal) => directRead(client => client.scopedReader(signal).mergeDiffs(ref, page)),
  mergeVersionFiles: (ref: WorkRef, version: number, signal?: AbortSignal) =>
    directRead(client => client.scopedReader(signal).mergeVersionFiles(ref, version)),
  postDiffComment: (ref: WorkRef, body: string, position: DiffPosition) => directRead(client => client.postDiffComment(ref, body, position)),
  work: async (ref: WorkRef) => direct() ? directRead(client => client.work(ref)) :
    isDemo ? (await sample()).work(ref) : request<WorkDetail>(workPath(ref)),
  cherryPickBranches: async (project: number, signal?: AbortSignal): Promise<string[]> =>
    direct() ? directRead(client => client.scopedReader(signal).writableBranches(project)) : isDemo ? (await sample()).cherryPickBranches(project) :
      request(`/api/projects/${project}/cherry-pick-branches`, 'GET', undefined, signal),
  cherryPickMerge: async (ref: WorkRef, target: CherryPickTarget): Promise<CherryPickResult> =>
    direct() ? directRead(client => client.cherryPickMerge(ref, target)) : isDemo ? (await sample()).cherryPickMerge(ref, target) :
      request(workPath(ref) + '/cherry-pick', 'POST', target),
  rebaseMerge: async (ref: IssueRef): Promise<void> =>
    direct() ? directRead(client => client.startMergeRebase(ref)) : isDemo ? (await sample()).rebaseMerge(ref) :
      request(workPath({ ...ref, kind: 'merge_request' }) + '/rebase', 'PUT'),
  mergeRebaseStatus: async (ref: IssueRef, signal?: AbortSignal): Promise<MergeRebaseStatus> =>
    direct() ? directRead(client => client.checkMergeRebase(ref, signal)) : isDemo ? (await sample()).mergeRebaseStatus(ref) :
      request(workPath({ ...ref, kind: 'merge_request' }) + '/rebase', 'GET', undefined, signal),
  editAutoMerge: async (ref: IssueRef, edit: AutoMergeEdit): Promise<AutoMergeResult> =>
    direct() ? directRead(client => client.saveAutoMerge(ref, edit)) : isDemo ? (await sample()).editAutoMerge(ref, edit) :
      request<{ result: AutoMergeResult }>(workPath({ ...ref, kind: 'merge_request' }) + '/auto-merge', 'PUT', edit).then(({ result }) => result),
  workEditOptions: async (ref: WorkRef) => direct() ? directRead(client => client.workEditOptions(ref)) :
    isDemo ? (await sample()).workEditOptions(ref) : request<WorkOptions>(workPath(ref) + '/edit-options'),
  editWork: async (ref: WorkRef, patch: WorkEdit, group?: number) => direct() ? directRead(client => client.saveWork(ref, patch)) : isDemo ? (await sample()).editWork(ref, patch) :
    request<WorkDetail>(workPath(ref) + params({ group }), 'PUT', patch),
  cloneIssue: async (ref: IssueRef, targetProjectId: number, group?: number): Promise<Issue> =>
    direct() ? directRead(client => client.cloneIssue(ref, targetProjectId)) : isDemo ? (await sample()).cloneIssue(ref, targetProjectId) :
      request(`/api/issues/${refPath(ref)}/clone` + params({ group }), 'POST', { targetProjectId }),
  issueLinks: async (ref: IssueRef, signal?: AbortSignal): Promise<Dependency[]> =>
    direct() ? directRead(client => client.scopedReader(signal).links(ref)) : isDemo ? (await sample()).links(ref) :
      request<Dependency[]>(`/api/issues/${refPath(ref)}/links`, 'GET', undefined, signal),
  relatedMergeRequests: async (ref: IssueRef, signal?: AbortSignal): Promise<MergeRequest[]> =>
    direct() ? directRead(client => client.scopedReader(signal).relatedMergeRequests(ref)) : isDemo ? (await sample()).relatedMergeRequests(ref) :
      request<MergeRequest[]>(`/api/issues/${refPath(ref)}/related-merge-requests`, 'GET', undefined, signal),
  discussions: async (ref: WorkRef) => direct() ? directRead(client => client.discussions(ref)) :
    isDemo ? (await sample()).discussions(ref) : request<Discussion[]>(workPath(ref) + '/discussions'),
  postComment: async (ref: WorkRef, body: string, thread?: string) => {
    if (direct()) return directRead(client => client.comment(ref, body, thread));
    if (isDemo) return (await sample()).postComment(ref, body, thread);
    await request(workPath(ref) + '/discussions', 'POST', { body, thread });
  },
  editComment: async (ref: WorkRef, thread: string, note: number, body: string) => {
    if (direct()) return directRead(client => client.saveComment(ref, thread, note, body));
    if (isDemo) return (await sample()).editComment(ref, thread, note, body);
    await request(workPath(ref) + '/discussions/' + encodeURIComponent(thread) + '/notes/' + note, 'PUT', { body });
  },
  milestones: async (group: number, refresh = false) => direct() ? directRead(client => client.milestoneCatalog(group, refresh)) :
    isDemo ? (await sample()).milestones() : request<Milestone[]>(`/api/groups/${group}/milestones`),
  milestone: async (ref: MilestoneRef) => direct() ? directRead(client => client.milestone(ref)) :
    isDemo ? (await sample()).milestone(ref) : request<MilestoneDetail>(milestonePath(ref)),
  milestoneItems: async (ref: MilestoneRef, title: string) => direct() ? directRead(client => client.milestoneItems(ref, title)) :
    isDemo ? (await sample()).milestoneItems(ref) : request<MilestoneItems>(milestonePath(ref) + '/items'),
  editMilestone: async (ref: MilestoneRef, patch: MilestoneEdit) => direct() ? directRead(client => client.saveMilestone(ref, patch)) : isDemo ? (await sample()).editMilestone(ref, patch) :
    request<MilestoneDetail>(milestonePath(ref), 'PUT', patch),
  personal: async (refresh = false) => {
    if (direct()) return directRead(client => client.personal(refresh));
    return isDemo ? (await sample()).personal() : request<PersonalOverview>('/api/personal' + params({ refresh: refresh || undefined }));
  },
  personalIssues: async (page: number, q: string, signal?: AbortSignal) => {
    if (direct()) return directRead(client => client.scopedReader(signal).personalIssues({ page, q }));
    if (!isDemo) return request<Page<Issue>>('/api/personal/issues' + params({ page, q }), 'GET', undefined, signal);
    return pageOf((await sample()).assignedIssues('opened', q), page);
  },
  personalIssueList: async (state: IssueStateFilter, q: string, orderBy: IssueDateOrder, publish: (issues: Issue[]) => void, signal: AbortSignal) => {
    if (isDemo) return sortIssuesByDate((await sample()).assignedIssues(state, q), orderBy);
    const options = { state, q, size: 100, orderBy };
    const preview = (items: Issue[]) => publish(sortIssuesByDate(items, orderBy));
    const issues = direct() ? await directRead(client => {
      const reader = client.scopedReader(signal);
      return collectIssuePages(page => reader.personalIssues({ ...options, page }), preview);
    }) : await collectIssuePages(
      page => request<Page<Issue>>('/api/personal/issues' + params({ ...options, page }), 'GET', undefined, signal), preview);
    return sortIssuesByDate(issues, orderBy);
  },
  directProject: (id: number, signal?: AbortSignal) => directRead(client => client.scopedReader(signal).project(id)),
  directGroups: (publish?: (groups: Group[]) => void) => directRead(client => client.groups(publish)),
  directProjects: (group: number, publish?: (projects: Project[]) => void) => directRead(client => client.workspaceProjects(group, publish)),
  directAssigned: (publish: (value: { items: Issue[]; complete: boolean }) => void) => directRead(async client => {
    const first = await client.assignedPreview();
    if (first.hasMore) publish({ items: first.items, complete: false });
    return { items: await client.assigned(), complete: true };
  }),
  directMentions: () => directRead(client => client.myMentions('pending')),
  directReviews: (publish?: (items: MergeRequest[]) => void) => directRead(async client => {
    const reviews = (items: MergeRequest[]) => items.filter(item => item.roles.includes('Review requested'));
    return reviews(await client.myMerges('opened', publish && (items => { const value = reviews(items); if (value.length) publish(value); })));
  }),
  directTimeline: (kind: 'all' | 'upcoming' | 'activity', page: number, size = 25, q = '') =>
    directRead(client => client.personalTimeline(kind, page, size, q)),
  refreshPersonal: () => directRead(async client => { client.refreshPersonal(); }),
  todos: async (view: 'mentions' | 'inbox', state: 'pending' | 'done' | 'all', page: number, q = '') => {
    if (direct()) return directRead(async client => view === 'mentions' ? todoPage(await client.myMentions(state === 'done' ? 'done' : 'pending'), page, false, q) :
      client.activityInbox(state, page, q));
    return isDemo ? (await sample()).mentions(view, state, page, q) : request<Page<Todo>>(`/api/personal/${view}` + params({ state, page, q }));
  },
  merges: async ({ page, state, role, q, publish, failed, signal }: {
    page: number; state: MergeState; role?: MergeRole; q: string; publish?: (items: Page<MergeRequest>) => void;
    failed?: boolean; signal?: AbortSignal;
  }) => {
    if (direct() && state === 'opened' && failed) return directRead(client => client.failedMerges(page, role, q, signal, publish));
    if (direct()) return directRead(async client => mergePage(await client.myMerges(state, page === 1 && publish ? items => {
      const first = mergePage(items, page, role, q);
      if (first.items.length) publish({ ...first, partial: true, total: null });
    } : undefined), page, role, q));
    return isDemo ? (await sample()).merges(page, state, role, q) : request<Page<MergeRequest>>('/api/personal/merges' + params({ page, state, role, q }));
  },
  userProfile: async (username: string, signal?: AbortSignal): Promise<UserProfile | null> =>
    direct() ? directRead(client => client.scopedReader(signal).userProfile(username)) : isDemo ? (await sample()).userProfile(username) :
      request('/api/users/profile' + params({ username })),
  desktopTodos: (since: number) => direct() ? directRead(client => client.desktopTodos(since)) :
    request<Todo[]>('/api/personal/desktop-notifications' + params({ since })),
  observeDirectActivity: (listener: (snapshot: ActivitySnapshot) => void, follows: FollowedIssueProjects) =>
    directRead(client => client.observeActivity(listener, follows)),
  refreshDirectActivity: () => directRead(async client => { await client.refreshActivity(); }),
  management: async (group: number, filters: Filters, refresh = false, publish?: (value: ManagementOverview) => void): Promise<ManagementOverview> => {
    if (direct()) return directRead(client => client.management(group, filters, refresh, publish));
    if (!isDemo) {
      if (refresh) await request(`/api/groups/${group}/refresh`, 'POST', {});
      return request(`/api/groups/${group}/overview` + params(filters));
    }
    const { projects, issues, milestones, group: demoGroup } = (await sample()).management(filters);
    const { summarize } = await import('./metrics.ts');
    return { ...summarize(issues, milestones), projects, sync: { updatedAt: new Date().toISOString(), state: 'ready', indexed: demoGroup.indexed } };
  },
  epics: async (group: number, refresh = false) =>
    direct() ? directRead(client => client.epics(group, refresh)) : isDemo ? (await sample()).epics() : request<Epic[]>(`/api/groups/${group}/epics`),
  epic: async (group: number, ref: IssueRef) =>
    direct() ? directRead(client => client.epic(group, ref)) : isDemo ? (await sample()).epic(ref) : request<EpicDetail>(`/api/groups/${group}/epics/${refPath(ref)}`),
  createEpic: async (group: number, input: EpicInput) =>
    direct() ? directRead(client => client.newEpic(group, input)) : isDemo ? (await sample()).createEpic(input) : request<Epic>(`/api/groups/${group}/epics`, 'POST', input),
  setEpicMember: async (group: number, ref: IssueRef, target: IssueRef, remove: boolean) => {
    if (direct()) return directRead(client => client.changeEpicMember(group, ref, target, remove));
    const member = { projectId: target.projectId, iid: target.iid };
    if (isDemo) return (await sample()).setEpicMember(ref, member, remove);
    await request(`/api/groups/${group}/epics/${refPath(ref)}/members`, remove ? 'DELETE' : 'PUT', member);
  },
  managementIssues: async (group: number, filters: Filters & { state?: 'opened' | 'closed' }, page: number,
    publish?: (value: Page<Issue>) => void, signal?: AbortSignal) => {
    if (direct()) return directRead(client => client.managementIssues(group, filters, page, publish, signal));
    if (!isDemo) return request<Page<Issue>>(`/api/groups/${group}/issues` + params({ ...filters, page }));
    const { issues } = (await sample()).management(filters);
    return pageOf(issues.filter(issue => !filters.state || issue.state === filters.state), page);
  },
  workspace: async (group: number | undefined, { publish, signal, preview = false }: {
    publish?: (value: WorkspaceData) => void; signal?: AbortSignal; preview?: boolean;
  } = {}): Promise<WorkspaceData> => {
    if (isDemo) return (await sample()).workspace(group);
    if (group === undefined) {
      const data = (issues: Issue[], ready: boolean): WorkspaceData => ({
        issues, projects: [...new Map(issues.map(issue =>
          [issue.projectId, { id: issue.projectId, name: issue.project, path: issue.project }])).values()],
        sync: { updatedAt: ready ? new Date().toISOString() : null, state: ready ? 'ready' : 'loading', indexed: false },
      });
      if (direct()) {
        const issues = await directRead(client => client.scopedReader(signal)
          .personalBoardIssues(publish && (first => publish(data(first, false)))));
        return data(issues, true);
      }
      const issues = await collectIssuePages(
        page => request<Page<Issue> | Issue[]>('/api/personal/board' + params({ page }), 'GET', undefined, signal),
        publish && (first => publish(data(first, false))));
      return data(issues, true);
    }
    if (direct()) return directRead(client => client.workbench(group, publish, preview ? { signal } : undefined));
    const path = `/api/groups/${group}/workspace`;
    const first = await request<WorkspacePage>(path, 'GET', undefined, signal);
    const records = new Map(first.issues.map(issue => [issueKey(issue), issue]));
    const { projects, sync } = first;
    if (preview && first.hasMore && first.issues.length) publish?.({ issues: first.issues, projects, sync: { ...sync, state: 'loading' } });
    let more = first.hasMore;
    for (let page = 2; more; page++) {
      const next = await request<WorkspacePage>(path + params({ page }), 'GET', undefined, signal);
      if (next.sync.updatedAt !== sync.updatedAt || next.projects.map(project => project.id).join() !== projects.map(project => project.id).join()) {
        const partial = { issues: [], projects: next.projects, sync: { ...next.sync, state: 'loading' as const } };
        return partial;
      }
      for (const issue of next.issues) records.set(issueKey(issue), issue);
      more = next.hasMore;
    }
    return { issues: [...records.values()], projects, sync };
  },
  workbenchPage: (group: number, page: number, plan: WorkspacePlanning, publish?: (value: WorkspaceData) => void, signal?: AbortSignal) =>
    directRead(client => client.workbenchPage(group, page, plan, publish, signal)),
  changeWorkspaceIssues: async (group: number, patches: IssueChange[]): Promise<IssueChangeResult[]> =>
    direct() ? directRead(client => client.changeWorkspaceIssues(group, patches)) : isDemo ? (await sample()).changeWorkspaceIssues(patches) :
      request(`/api/groups/${group}/workspace/changes`, 'POST', patches),
  createWorkspaceIssue: async (group: number, draft: IssueDraft, recoverOnly: boolean): Promise<{ issue: Issue; warning?: string }> =>
    direct() ? directRead(client => client.createWorkspaceIssue(group, draft, recoverOnly)) : isDemo ? (await sample()).createWorkspaceIssue(draft, recoverOnly) :
      request(`/api/groups/${group}/workspace/issues`, 'POST', { draft, recoverOnly }),
  projectWorkOptions: async (group: number, project: number): Promise<WorkOptions> =>
    direct() ? directRead(client => client.projectWorkOptions(group, project)) : isDemo ? (await sample()).workEditOptions({ projectId: project, iid: 0, kind: 'issue' }) :
      request(`/api/groups/${group}/workspace/projects/${project}`),
  refreshWorkspace: async (group: number | undefined, full: boolean) => {
    if (isDemo || group === undefined) return;
    if (direct()) await directRead(client => client.refreshWorkbench(group, full));
    else await request(`/api/groups/${group}/refresh`, 'POST', { full });
  },
  findProjects: async (q: string, page: number, signal?: AbortSignal): Promise<Page<Project & { url: string }>> =>
    direct() ? directRead(client => client.scopedReader(signal).findProjects(q, page)) : isDemo ? (await sample()).notificationProjects(q, page) :
      request('/api/personal/notification-projects' + params({ q, page }), 'GET', undefined, signal),
  projectNotification: async (id: number): Promise<NotificationSnapshot> =>
    direct() ? directRead(client => client.projectNotification(id)) : isDemo ? (await sample()).projectNotification(id) :
      request(`/api/personal/notification-projects/${id}`),
  editProjectNotification: async (id: number, edit: NotificationEdit): Promise<NotificationSnapshot> =>
    direct() ? directRead(client => client.saveProjectNotification(id, edit)) : isDemo ? (await sample()).editProjectNotification(id, edit) :
      request(`/api/personal/notification-projects/${id}`, 'PUT', edit),
  workspaceGantt: async (source: GanttSource) =>
    direct() ? directRead(client => client.workspaceGantt(source)) : isDemo ? (await sample()).workspaceGantt() :
      request<{ archive: string }>('/api/workspace/gantt' + params(source)),
  workspaceAI: async (action: WorkspaceAIAction, input: WorkspaceAIInput): Promise<string> => {
    if (isDemo) return (await sample()).workspaceAI(action, input);
    if (direct()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return invoke('prism_workspace_ai', workspaceAIPrompt(action, input));
    }
    const response = await request<{ text: string }>('/api/workspace/ai', 'POST', { action, input });
    return response.text;
  },
  detail: async (ref: IssueRef, group?: number) => {
    if (direct()) return directRead(client => client.detail(ref, group));
    if (!isDemo) return request<IssueDetail>(`/api/issues/${refPath(ref)}` + params({ group }));
    const detail = (await sample()).detail(ref);
    if (!detail) throw new ApiError('This issue is unavailable.', 404);
    return detail;
  },
  plan: async (group: number, ref: IssueRef, update: Update) =>
    direct() ? directRead(client => client.plan(group, ref, update)) :
      isDemo ? (await sample()).plan(ref, update.assigneeId, update.milestoneId, update.expectedUpdatedAt) :
      request<Issue>(`/api/groups/${group}/issues/${refPath(ref)}/plan`, 'PATCH', update),
  dependencies: async (group: number, ref: IssueRef) =>
    direct() ? directRead(client => client.dependencies(group, ref)) :
      isDemo ? (await sample()).links(ref) : request<Dependency[]>(`/api/groups/${group}/issues/${refPath(ref)}/dependencies`),
  setDependency: async (group: number, source: IssueRef, target: IssueRef, remove: boolean) => {
    if (direct()) return directRead(client => client.setDependency(group, source, target, remove));
    if (isDemo) return (await sample()).setLink(source, target, remove);
    await request(`/api/groups/${group}/dependencies`, remove ? 'DELETE' : 'PUT',
      { source: { projectId: source.projectId, iid: source.iid }, target: { projectId: target.projectId, iid: target.iid } });
  },
  personalToken: async (token: string | null) => {
    if (isDemo) return (await sample()).setPersonalToken(token !== null);
    await request('/api/settings/personal-token', token ? 'PUT' : 'DELETE', token ? { token } : undefined);
  },
  groupToken: async (group: number, token: string | null, tokenId?: number) => {
    if (isDemo) return (await sample()).setGroupToken(token !== null);
    await request(`/api/groups/${group}/token`, token ? 'PUT' : 'DELETE', token ? { token, tokenId } : undefined);
  },
  checkGlql: (group: number, type: 'Issue' | 'MergeRequest') =>
    direct() ? directRead(client => client.checkGlql(group, type)) :
      request<{ matches: boolean; enabled: boolean; count: number; restMs: number; glqlMs: number | null }>(
      `/api/groups/${group}/glql-check`, 'POST', { type }),
  login: async (onCode: (value: string) => void, signal: AbortSignal) => {
    if (!desktop) { location.assign('/api/auth/gitlab'); return; }
    const { invoke } = await import('@tauri-apps/api/core');
    const { code } = await invoke<{ code: string }>('prism_login');
    onCode(code);
    for (let attempt = 0; attempt < 120 && !signal.aborted; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 2_500));
      if (signal.aborted) break;
      if (await invoke<boolean>('prism_poll_login')) return;
    }
    if (!signal.aborted) throw new Error('The sign-in request expired. Try again.');
  },
  logout: async () => {
    if (direct()) return (await local()).logout();
    await request('/api/logout', 'POST', {});
    if (desktop) {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('prism_forget_session');
    }
  },
  open: async (url: string) => {
    if (!url || !/^https?:\/\//i.test(url)) return;
    if (!desktop) { window.open(url, '_blank', 'noopener,noreferrer'); return; }
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('prism_open_link', { url, direct: direct() });
  },
};

export const sameIssue = (a: IssueRef, b: IssueRef) => issueKey(a) === issueKey(b);
