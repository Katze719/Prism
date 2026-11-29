import type { Dependency, Discussion, Epic, EpicDetail, EpicInput, Filters, Issue, IssueDetail, IssueRef, ManagementOverview, MergeRequest, Milestone, MilestoneDetail, MilestoneEdit, MilestoneItems, MilestoneRef, Page, PersonalOverview, Todo, Viewer, WorkDetail, WorkEdit, WorkOptions, WorkRef } from './model.ts';
import { isMention, issueKey, pageOf } from './model.ts';
import type { DirectReader } from './standalone.ts';

export const desktop = '__TAURI_INTERNALS__' in window;
export type DesktopMode = 'direct' | 'server';
type DesktopInfo = { server: string | null; serverSession: boolean };
let desktopMode: DesktopMode = 'direct';
const direct = () => desktop && desktopMode === 'direct';
export const isDemo = !desktop && (import.meta.env.VITE_PRISM_DEMO === 'true' ||
  (import.meta.env.DEV && import.meta.env.MODE !== 'gitlab' && import.meta.env.VITE_PRISM_DEMO !== 'false'));

export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

type Update = { assigneeId: number | null; milestoneId: number | null; expectedUpdatedAt: string };

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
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
      method, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    status = response.status;
    value = status === 204 ? undefined : await response.json();
  }
  if (status >= 400) {
    if (status === 401 && path !== '/api/viewer') window.dispatchEvent(new Event('prism-session-expired'));
    throw new ApiError((value as { message?: string })?.message ?? 'Prism could not complete the request.', status);
  }
  return value as T;
}

const params = (values: object) => {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined && value !== '') search.set(name, String(value));
  }
  const query = search.toString();
  return query ? `?${query}` : '';
};
const refPath = ({ projectId, iid }: IssueRef) => `${projectId}/${iid}`;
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

export const api = {
  desktopInfo: async () => (await import('@tauri-apps/api/core')).invoke<DesktopInfo>('prism_desktop_info'),
  setDesktopMode: (mode: DesktopMode) => { desktopMode = mode; },
  connectDirect: async (url: string, token: string) => (await local()).connect(url, token),
  connectDirectOauth: async (url: string, clientId: string) => (await local()).connectOauth(url, clientId),
  cancelDirectOauth: async () => (await local()).cancelOauth(),
  viewer: async () => direct() ? (await local()).viewer() : isDemo ? (await sample()).viewer() : request<Viewer>('/api/viewer'),
  personal: async (refresh = false) => {
    if (direct()) return directRead(client => client.personal(refresh));
    return isDemo ? (await sample()).personal() : request<PersonalOverview>('/api/personal' + params({ refresh: refresh || undefined }));
  },
  personalIssues: async (page: number, q: string) => {
    if (direct()) return directRead(client => client.personalPage(page, q));
    if (!isDemo) return request<Page<Issue>>('/api/personal/issues' + params({ page, q }));
    return pageOf((await sample()).personal().issues.filter(issue => `${issue.title} ${issue.project} #${issue.iid}`.toLowerCase().includes(q.toLowerCase())), page);
  },
  todos: async (view: 'mentions' | 'inbox', state: 'pending' | 'done', page: number) => {
    if (direct()) return directRead(async client => {
      const todos = await client.myTodos(state);
      return pageOf(view === 'mentions' ? todos.filter(isMention) : todos, page);
    });
    return isDemo ? (await sample()).mentions(view, state, page) : request<Page<Todo>>(`/api/personal/${view}` + params({ state, page }));
  },
  merges: async (page: number) => {
    if (direct()) return directRead(async client => pageOf(await client.myMerges(), page));
    return isDemo ? (await sample()).merges(page) : request<Page<MergeRequest>>('/api/personal/merges' + params({ page }));
  },
  management: async (group: number, filters: Filters, refresh = false): Promise<ManagementOverview> => {
    if (direct()) return directRead(client => client.management(group, filters, refresh));
    if (!isDemo) {
      if (refresh) await request(`/api/groups/${group}/refresh`, 'POST', {});
      return request(`/api/groups/${group}/overview` + params(filters));
    }
    const { projects, issues, milestones, group: demoGroup } = (await sample()).management(filters);
    const { summarize } = await import('./metrics.ts');
    return { ...summarize(issues, milestones), projects, sync: { updatedAt: new Date().toISOString(), state: 'ready', indexed: demoGroup.indexed } };
  },
  epics: async (group: number) =>
    direct() ? directRead(client => client.epics(group)) : isDemo ? (await sample()).epics() : request<Epic[]>(`/api/groups/${group}/epics`),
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
  managementIssues: async (group: number, filters: Filters & { state?: 'opened' | 'closed' }, page: number) => {
    if (direct()) return directRead(client => client.managementIssues(group, filters, page));
    if (!isDemo) return request<Page<Issue>>(`/api/groups/${group}/issues` + params({ ...filters, page }));
    const { issues } = (await sample()).management(filters);
    return pageOf(issues.filter(issue => !filters.state || issue.state === filters.state), page);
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
