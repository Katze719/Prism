import { InboxSnoozeProvider } from './inbox-snooze.tsx';
import { Activity, AtSign, Bell, CalendarDays, ChevronDown, ChevronRight, CircleDot, CircleHelp, Code2, Columns3, GitPullRequest, Inbox, Layers3, LayoutGrid, Link2, ListTodo, LoaderCircle, Menu, Plus, RefreshCw, Search, Settings, TriangleAlert, Users } from 'lucide-react';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api, ApiError, desktop, desktopIndexEnabled, isDemo } from './api.ts';
import type { DesktopMode } from './api.ts';
import type { DetailRef, Epic, Filters, Group, Issue, IssueRef, ManagementOverview, MergeRequest, MergeRole, MergeState, Page, Person, Project, SavedSearch, TimelineKind, Todo, Viewer } from './model.ts';
import { isOverdue, issueKey, matchesTabQuery, mergeRoles, mergeStates, timelinePage } from './model.ts';
import { Dropdown } from './dropdown.tsx';
import { Modal } from './modal.tsx';
import { useCachedResource, useResource, WorkspaceResourceCache } from './resource.ts';
import { ActivityChart, Avatar, Brand, Card, Empty, EpicList, errorMessage, IssueTable, MRList, Notice, Pager, Stat, SyncStatus, TabSearch, TextLink, Timeline, TodoList, WorkloadList } from './ui.tsx';
import { usePreference, useRefreshShortcut } from './workspace-state.ts';
import { NotificationProvider } from './notification-state.tsx';
import { DesktopNotificationProvider, DesktopNotificationSettings, useActivityFeed, useInboxActivity } from './desktop-notifications.tsx';
import { MentionProvider } from './mentions.tsx';
import { defaultShortcuts, preferenceKey, shortcutChord, tableScale } from './workspace-shortcuts.ts';

const PersonalBoard = lazy(() => import('./workspace-views.tsx').then(module => ({ default: module.PersonalBoard })));
const WorkPlanning = lazy(() => import('./workspace-views.tsx').then(module => ({ default: module.WorkPlanning })));
const ProjectDrafts = lazy(() => import('./project-drafts.tsx').then(module => ({ default: module.ProjectDrafts })));
const WorkspaceReports = lazy(() => import('./workspace-report-view.tsx').then(module => ({ default: module.WorkspaceReports })));
const DependencyGantt = lazy(() => import('./workspace-integrations-view.tsx').then(module => ({ default: module.DependencyGantt })));
const NotificationProjects = lazy(() => import('./workspace-integrations-view.tsx').then(module => ({ default: module.NotificationProjects })));
const PipelineBadge = lazy(() => import('./merge-pipeline.tsx').then(module => ({ default: module.PipelineBadge })));
const ActivityInbox = lazy(() => import('./activity-inbox.tsx').then(module => ({ default: module.ActivityInbox })));
const DependencyPanel = lazy(() => import('./dialogs.tsx').then(module => ({ default: module.DependencyPanel })));
const ItemDialog = lazy(() => import('./dialogs.tsx').then(module => ({ default: module.ItemDialog })));
const SettingsDialog = lazy(() => import('./dialogs.tsx').then(module => ({ default: module.SettingsDialog })));
const MilestoneDialog = lazy(() => import('./details.tsx').then(module => ({ default: module.MilestoneDialog })));
const WorkDialog = lazy(() => import('./details.tsx').then(module => ({ default: module.WorkDialog })));
const MilestoneSchedule = lazy(() => import('./milestone-schedule.tsx').then(module => ({ default: module.MilestoneSchedule })));
const CreateEpicDialog = lazy(() => import('./roadmap.tsx').then(module => ({ default: module.CreateEpicDialog })));
const EpicMembers = lazy(() => import('./roadmap.tsx').then(module => ({ default: module.EpicMembers })));
const SearchView = lazy(() => import('./search-dialog.tsx').then(module => ({ default: module.SearchView })));
const GlobalSearchDialog = lazy(() => import('./search-dialog.tsx').then(module => ({ default: module.GlobalSearchDialog })));
const SignInHelp = lazy(() => import('./sign-in-help.tsx').then(module => ({ default: module.SignInHelpLauncher })));

function SignInHelpLauncher(props: React.ComponentProps<typeof SignInHelp>) {
  return <Suspense fallback={null}><SignInHelp {...props} /></Suspense>;
}

const personalNav = [
  { id: 'overview', title: 'Overview', icon: LayoutGrid },
  { id: 'issues', title: 'My Issues', icon: CircleDot },
  { id: 'board', title: 'Work Item Board', icon: Columns3 },
  { id: 'mentions', title: 'My Mentions', icon: AtSign },
  { id: 'merges', title: 'Merge Requests', icon: GitPullRequest },
  { id: 'timeline', title: 'My Timeline', icon: CalendarDays },
  { id: 'inbox', title: 'Activity Inbox', icon: Inbox },
  { id: 'search', title: 'Search', icon: Search },
  { id: 'notifications', title: 'GitLab Notifications', icon: Bell },
] as const;

const managementNav = [
  { id: 'overview', title: 'Overview', icon: LayoutGrid },
  { id: 'roadmap', title: 'Epics & Roadmaps', icon: Layers3 },
  { id: 'workload', title: 'Team Workload', icon: Users },
  { id: 'analytics', title: 'Project Analytics', icon: Activity },
  { id: 'sprints', title: 'Sprint Planning', icon: CalendarDays },
  { id: 'milestones', title: 'Milestones', icon: CalendarDays },
  { id: 'dependencies', title: 'Dependencies', icon: Link2 },
] as const;

type Space = 'personal' | 'management';
type View = typeof personalNav[number]['id'] | typeof managementNav[number]['id'];
type MergeFilters = { mergeState?: MergeState; mergeRole?: MergeRole; failedCi?: boolean };
type Location = { space: Space; view: View } & MergeFilters;
const mergeStateLabels: Record<MergeState, string> = { opened: 'Open', merged: 'Merged', closed: 'Closed' };
const navigation = (space: Space) => space === 'personal' ? personalNav.filter(item => item.id !== 'search' || desktopIndexEnabled()) : managementNav;
const spaceTitle = (space: Space) => space === 'personal' ? 'Personal' : 'Management';

function readLocation(): Location {
  const [path, query] = location.hash.slice(1).split('?');
  const [spaceHash, viewHash] = path.split('/');
  const space: Space = spaceHash === 'management' ? 'management' : 'personal';
  const view = navigation(space).find(item => item.id === viewHash)?.id ?? 'overview';
  if (view !== 'merges') return { space, view };
  const params = new URLSearchParams(query);
  const mergeState = mergeStates.find(state => state === params.get('state')) ?? 'opened';
  return { space, view, mergeState, failedCi: mergeState === 'opened' && params.get('ci') === 'failed',
    mergeRole: mergeRoles.find(role => role === params.get('role')) };
}

function Title({ title, detail, children }: { title: string; detail: string; children?: ReactNode }) {
  return <div className="page-heading"><div><h1>{title}</h1><p>{detail}</p></div>{children && <div className="heading-actions">{children}</div>}</div>;
}

function Pending() {
  return <div className="card pending-panel" role="status"><LoaderCircle size={19} /> Loading workspace…</div>;
}

function ErrorNotice({ error, retry }: { error?: string; retry: () => void }) {
  return error ? <Notice error action={<button className="button small-button" type="button" onClick={retry}>Retry</button>}>{error}</Notice> : null;
}

function syncFor(resources: { loading: boolean; updatedAt?: string; error?: string }[], refreshing = false) {
  return {
    loading: refreshing || resources.some(resource => resource.loading),
    error: resources.some(resource => resource.error),
    updatedAt: resources.map(resource => resource.updatedAt).filter(Boolean).sort()[0],
  };
}

function Login({ onLogin, gitlabUrl, switchMode }: { onLogin: () => void; gitlabUrl: string | null; switchMode?: () => void }) {
  const [pending, setPending] = useState(false);
  const [code, setCode] = useState('');
  const [error, setError] = useState(new URLSearchParams(location.search).has('auth_error') ? 'GitLab sign-in could not be completed. Try again.' : '');
  const controller = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => controller.current?.abort(), []);
  const signIn = async () => {
    setPending(true); setError(''); setCode('');
    const run = new AbortController();
    controller.current = run;
    try { await api.login(setCode, run.signal); if (!run.signal.aborted) onLogin(); }
    catch (value) { if (!run.signal.aborted) setError(errorMessage(value)); }
    finally { if (!run.signal.aborted) setPending(false); }
  };
  return <main className="login-shell"><div className="login-card"><Brand /><h1>Open your workspace</h1>
    <p>Sign in to view issues, reviews, and team planning from your GitLab account.</p>
    {gitlabUrl && <p className="login-instance">{new URL(gitlabUrl).hostname}</p>}
    <button className="button primary" type="button" onClick={() => void signIn()} disabled={pending}>
      {pending ? <LoaderCircle className="spin" size={17} /> : <GitPullRequest size={17} />} {pending ? 'Waiting for GitLab…' : 'Sign in with GitLab'}
    </button>
    {code && <Notice>Check that the code in your browser is <strong>{code}</strong>, then confirm the connection.</Notice>}
    {error && <Notice error>{error}</Notice>}
    <SignInHelpLauncher initial={desktop ? 'pair' : 'web'} />
    {switchMode && <button className="text-link" type="button" onClick={switchMode}>Connect directly to GitLab</button>}
  </div></main>;
}

function DirectLogin({ onLogin, gitlabUrl, switchMode, connectionError }: {
  onLogin: () => Promise<void>; gitlabUrl: string | null; switchMode?: () => void; connectionError?: string;
}) {
  const [url, setUrl] = useState(gitlabUrl ?? '');
  const [token, setToken] = useState('');
  const [clientId, setClientId] = useState('');
  const [oauth, setOAuth] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const update = async (disconnect = false) => {
    setBusy(true); setError('');
    try {
      if (disconnect) { await api.logout(); setUrl(''); }
      else if (oauth) await api.connectDirectOauth(url, clientId);
      else await api.connectDirect(url, token);
      setToken('');
      await onLogin();
    } catch (value) { setError(errorMessage(value)); }
    finally { setBusy(false); }
  };

  return <main className="login-shell"><div className="login-card"><Brand /><h1>Connect directly to GitLab</h1>
    <div className="record-tabs">
      <button type="button" aria-pressed={!oauth} disabled={busy} onClick={() => { setOAuth(false); setError(''); }}>Access token</button>
      <button type="button" aria-pressed={oauth} disabled={busy} onClick={() => { setOAuth(true); setError(''); }}>Browser sign-in</button>
    </div>
    {oauth ? <p>Use a public GitLab OAuth application with the <code>api</code> scope and callback <code>http://127.0.0.1:48173/auth/callback</code>.</p> :
      <p>Use a personal access token with <code>api</code> to read and write, or <code>read_api</code> to browse your workspace.</p>}
    {gitlabUrl && !error && !connectionError && <Notice>GitLab rejected the current credentials. Connect again to continue.</Notice>}
    <form className="connection-form" onSubmit={event => { event.preventDefault(); void update(); }}>
      <label>GitLab URL<input type="url" required disabled={busy} value={url} onChange={event => setUrl(event.target.value)} placeholder="https://gitlab.example.com" /></label>
      {oauth ? <label>OAuth application ID<input required disabled={busy} autoComplete="off" value={clientId} onChange={event => setClientId(event.target.value)} /></label> :
        <label>Personal access token<input type="password" required disabled={busy} autoComplete="off" value={token} onChange={event => setToken(event.target.value)} placeholder="Paste a GitLab token" /></label>}
      <button type="submit" className="button primary" disabled={busy || !url.trim() || !(oauth ? clientId : token).trim()}>
        {busy ? <LoaderCircle className="spin" size={17} /> : <GitPullRequest size={17} />}{busy ? 'Connecting…' : oauth ? 'Continue in browser' : 'Connect to GitLab'}
      </button>
      {oauth && busy && <button type="button" className="button" onClick={() => void api.cancelDirectOauth().catch(value => setError(errorMessage(value)))}>Cancel browser sign-in</button>}
    </form>
    {(error || connectionError) && <Notice error>{error || connectionError}</Notice>}
    <SignInHelpLauncher initial={oauth ? 'oauth' : 'token'} />
    {gitlabUrl && <button className="text-link" type="button" disabled={busy} onClick={() => void update(true)}>Remove saved GitLab connection</button>}
    {switchMode && <button className="text-link" type="button" disabled={busy} onClick={switchMode}>Connect through Prism server</button>}
  </div></main>;
}

const fullDate = new Intl.DateTimeFormat('en', { weekday: 'long', month: 'long', day: 'numeric' });

function Sidebar({ current, user, go, settings, mobile, close, connected }: {
  current: Location; user: Person; go: (view: View, space?: Space) => void; settings: () => void; mobile: boolean; close: () => void; connected: boolean;
}) {
  const [spaceMenu, setSpaceMenu] = useState(false);
  const ModeIcon = current.space === 'personal' ? Code2 : LayoutGrid;
  return <>
    {mobile && <button className="sidebar-shade" type="button" aria-label="Close navigation" onClick={close} />}
    <aside className={`sidebar ${mobile ? 'sidebar-open' : ''}`}>
      <button className="brand-button" type="button" onClick={() => go('overview')} aria-label="Prism overview"><Brand /></button>
      <div className="workspace-switch">
        <button className="mode-button" type="button" onClick={() => setSpaceMenu(value => !value)}
          aria-label={`${spaceTitle(current.space)} Workspace`} aria-expanded={spaceMenu}>
          <span className="workspace-icon" aria-hidden="true"><ModeIcon size={18} /></span>
          <span><strong>{spaceTitle(current.space)}</strong><small>{current.space === 'personal' ? 'Developer view' : 'Team planning'}</small></span>
          <ChevronDown size={14} className="workspace-chevron" aria-hidden="true" />
        </button>
        {spaceMenu && <div className="workspace-menu">
          {(['personal', 'management'] as const).map(space => {
            const Icon = space === 'personal' ? Code2 : LayoutGrid;
            return <button key={space} type="button" onClick={() => { setSpaceMenu(false); go('overview', space); }} className={space === current.space ? 'chosen' : ''}><Icon size={17} />{spaceTitle(space)} Workspace</button>;
          })}
        </div>}
      </div>
      <nav aria-label={spaceTitle(current.space) + ' navigation'}>
        {navigation(current.space).map(({ id, title, icon: Icon }) =>
          <a className={current.view === id ? 'active' : ''} key={id} href={`#${current.space}/${id}`} aria-current={current.view === id ? 'page' : undefined}
            onClick={event => { event.preventDefault(); go(id); }}><Icon size={17} /><span>{title}</span></a>)}
      </nav>
      <div className="sidebar-footer">
        <button className="side-settings" type="button" onClick={settings}><Settings size={17} /> Settings</button>
        <div className="connection"><i className={`connection-dot ${connected ? '' : 'offline'}`} /><div><strong>{isDemo ? 'Demo workspace' : connected ? 'GitLab connected' : 'GitLab unavailable'}</strong>
          <small>{isDemo ? 'Sample data' : '@' + user.username}</small></div><CircleHelp size={15} className="muted" aria-hidden="true" /></div>
      </div>
    </aside>
  </>;
}

function Header({ current, user, go, search, settings, menu }: {
  current: Location; user: Person; go: (view: View, space?: Space) => void; search: () => void; settings: () => void; menu: () => void;
}) {
  const { unread, readInbox } = useInboxActivity();
  return <header className="topbar">
    <button className="icon-button mobile-menu" type="button" aria-label="Open navigation" onClick={menu}><Menu size={20} /></button>
    <div className="breadcrumbs"><button type="button" onClick={() => go('overview')}>{spaceTitle(current.space)}</button><ChevronRight size={13} /><span>{navigation(current.space).find(item => item.id === current.view)?.title}</span></div>
    <div className="header-actions">
      <button className="search-trigger" type="button" onClick={search} aria-label="Search GitLab"><Search size={16} /><span>Search GitLab...</span><kbd>{navigator.platform.includes('Mac') ? '⌘' : 'Ctrl'} K</kbd></button>
      <button className="icon-button notification" type="button" onClick={() => { readInbox(); go('inbox', 'personal'); }}
        aria-label={unread ? 'Activity inbox, new activity' : 'Activity inbox'}><Bell size={18} />
        {unread && <span className="notification-dot" aria-hidden="true" />}
      </button>
      <span className="header-divider" />
      <button className="account" type="button" onClick={settings} aria-label={user.name + ' settings'}><Avatar user={user} small /><span>{user.name}</span><ChevronDown size={14} /></button>
    </div>
  </header>;
}

type ShowIssue = (issue: Issue, group?: Group) => void;
type ShowItem = (item: Todo | MergeRequest) => void;
type ShowRecord = (target: DetailRef, noteId?: number) => void;

function mergeStatus(item: MergeRequest) {
  return item.projectId ? <Suspense fallback={null}><PipelineBadge target={{ projectId: item.projectId, iid: item.iid, kind: 'merge_request' }} /></Suspense> : null;
}

function Personal({ view, user, go, mergeState = 'opened', mergeRole, failedCi = false, onMergeState, onMergeRole, onCiFilter, onIssue, onItem, onRecord, revision, direct }: MergeFilters & {
  view: View; user: Person; go: (view: View) => void; onIssue: ShowIssue; onItem: ShowItem; onRecord: ShowRecord; revision: number; direct: boolean;
  onCiFilter: (failed: boolean) => void; onMergeRole: (role?: MergeRole) => void; onMergeState: (state: MergeState) => void;
}) {
  const { isUnread, readTodo } = useInboxActivity();
  const openActivity = (todo: Todo) => { readTodo(todo); onItem(todo); };
  const [paging, setPaging] = useState({ page: 1, role: mergeRole, mergeState, failedCi });
  const page = paging.role === mergeRole && paging.mergeState === mergeState && paging.failedCi === failedCi ? paging.page : 1;
  const setPage = (page: number) => setPaging({ page, role: mergeRole, mergeState, failedCi });
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  const [state, setState] = useState<'pending' | 'done'>('pending');
  const [timelineKind, setTimelineKind] = useState<TimelineKind>('all');
  const [refreshError, setRefreshError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => {
    const next = draft.trim();
    if (next === query) return;
    const timer = setTimeout(() => { setPaging({ page: 1, role: mergeRole, mergeState, failedCi }); setQuery(next); }, 200);
    return () => clearTimeout(timer);
  }, [draft, query, mergeRole, mergeState, failedCi]);
  const overview = view === 'overview';
  const personal = useCachedResource('personal-overview', () => api.personal(), { enabled: !direct && (overview || view === 'timeline'), revision });
  const assigned = useCachedResource('overview-assigned', api.directAssigned, { enabled: direct && overview, revision, keepComplete: true });
  const mentions = useCachedResource('overview-mentions', api.directMentions, { enabled: direct && overview, revision });
  const inbox = useActivityFeed(direct ? 'all' : 'pending', 1, '', revision, overview);
  const reviews = useCachedResource('overview-reviews', api.directReviews, { enabled: direct && overview, revision, keepComplete: true });
  const activity = useCachedResource(overview ? 'overview-timeline' : `personal-timeline:${timelineKind}:${page}:${query}`,
    () => api.directTimeline(overview ? 'all' : timelineKind, overview ? 1 : page, overview ? 3 : 25, query), { enabled: direct && (overview || view === 'timeline'), revision });
  const issues = useCachedResource<Page<Issue>>(`personal-issues:${page}:${query}`, (_, signal) => api.personalIssues(page, query, signal),
    { enabled: view === 'issues', revision });
  const todos = useCachedResource(`personal-mentions:${state}:${page}:${query}`,
    () => api.todos('mentions', state, page, query), { enabled: view === 'mentions', revision });
  const merges = useCachedResource<Page<MergeRequest>>(`personal-merges:${mergeState}:${mergeRole ?? ''}:${Boolean(failedCi)}:${page}:${query}`,
    (publish, signal) => api.merges({ page, state: mergeState, role: mergeRole, q: query, publish, failed: failedCi, signal }),
    { enabled: view === 'merges', revision, keepComplete: true });
  const data = personal.data;
  const overviewIssues = direct ? assigned.data?.items : data?.issues;
  const completeIssues = assigned.data?.complete ? assigned.data.items : undefined;
  const overviewReviews = direct ? reviews.data : data?.reviews;
  const overviewTimeline = direct ? activity.data?.items : data?.timeline;
  const sync = syncFor(overview ? direct ? [assigned, mentions, inbox, reviews, activity] : [personal, inbox] :
    [view === 'issues' ? issues : view === 'mentions' ? todos : view === 'merges' ? merges : direct ? activity : personal], refreshing);
  const status = <SyncStatus {...sync} error={refreshError || sync.error} />;
  const refresh = async () => {
    setRefreshing(true); setRefreshError('');
    try {
      if (direct) { await api.refreshPersonal(); assigned.reload(); mentions.reload(); reviews.reload(); activity.reload(); }
      else { await api.personal(true); personal.reload(); }
      if (overview) await inbox.reload();
      issues.reload(); todos.reload(); merges.reload();
    }
    catch (error) { setRefreshError(errorMessage(error)); }
    finally { setRefreshing(false); }
  };
  useRefreshShortcut(() => { if (!refreshing) void refresh(); });
  if (overview) return <>
    <Title title={`Welcome back, ${user.name.split(' ')[0]}`} detail="Here’s what needs your attention across GitLab.">
      {status}
      <div className="date-chip"><CalendarDays size={16} />{fullDate.format(new Date())}</div>
      <button className="icon-button border" type="button" aria-label="Refresh personal workspace" disabled={refreshing} onClick={() => void refresh()}><RefreshCw className={refreshing ? 'spin' : ''} size={16} /></button>
    </Title>
    <ErrorNotice error={personal.error ?? mentions.error ?? refreshError} retry={() => void refresh()} />
    {!direct && !data && !personal.error && <Pending />}
    {(direct || data) && <>
      <div className="stats">
        <Stat icon={CircleDot} tone="blue" label="Assigned to me" value={direct ? completeIssues?.length : data?.counts.issues} detail="Open issues" onClick={() => go('issues')} />
        <Stat icon={AtSign} tone="purple" label="New mentions" value={direct ? mentions.data?.length : data?.counts.mentions} detail="Pending GitLab To-dos" onClick={() => go('mentions')} />
        <Stat icon={GitPullRequest} tone="green" label="Review requests" value={direct ? reviews.data?.length : data?.counts.reviews} detail="Open merge requests" onClick={() => onMergeRole('Review requested')} />
        <Stat icon={TriangleAlert} tone="orange" label="Overdue" value={direct ? completeIssues?.filter(issue => isOverdue(issue)).length : data?.counts.overdue} detail="Issues past their due date" onClick={() => go('timeline')} />
      </div>
      <div className="dashboard-grid personal-overview-grid">
        <div className="overview-column">
          <Card title="My Issues" icon={CircleDot} action={<TextLink onClick={() => go('issues')}>View all issues</TextLink>}>
            <ErrorNotice error={assigned.error} retry={assigned.reload} />
            {overviewIssues ? <IssueTable issues={overviewIssues.slice(0, 5)} onIssue={onIssue} compact /> : !assigned.error && <Pending />}
          </Card>
          <Card title="My Timeline" icon={CalendarDays} action={<TextLink onClick={() => go('timeline')}>Full timeline</TextLink>}>
            <ErrorNotice error={activity.error} retry={activity.reload} />
            {overviewTimeline ? <Timeline items={overviewTimeline.slice(0, 3)} onNavigate={onRecord} /> : !activity.error && <Pending />}
          </Card>
        </div>
        <div className="overview-column">
          <Card title="Activity Inbox" icon={Inbox} action={<TextLink onClick={() => go('inbox')}>Open inbox</TextLink>}>
            <ErrorNotice error={inbox.error} retry={inbox.reload} />
            {inbox.data ? <TodoList items={inbox.data.items.slice(0, 3)} onTodo={openActivity} isUnread={isUnread} compact /> : !inbox.error && <Pending />}
          </Card>
          <Card title="Review Queue" icon={GitPullRequest} action={<TextLink onClick={() => onMergeRole('Review requested')}>View all review requests</TextLink>}>
            <ErrorNotice error={reviews.error} retry={reviews.reload} />
            {overviewReviews ? <MRList items={overviewReviews.slice(0, 2)} onMerge={onItem} renderStatus={direct ? mergeStatus : undefined} /> : !reviews.error && <Pending />}
          </Card>
        </div>
      </div>
    </>}
  </>;

  if (view === 'issues') return <><Title title="My Issues" detail="Open issues assigned to you across GitLab.">{status}</Title>
    <ErrorNotice error={refreshError || issues.error} retry={refreshError ? () => void refresh() : issues.reload} /><Card title="Assigned to me" icon={CircleDot}
      action={<TabSearch label="Search my issues" value={draft} onChange={setDraft} />}>
      {issues.data ? <><IssueTable issues={issues.data.items} onIssue={onIssue} /><Pager page={page} data={issues.data} onPage={setPage} /></> : !issues.error && <Pending />}
    </Card></>;

  if (view === 'mentions') {
    return <><Title title="My Mentions" detail="Mentions available in your GitLab To-do history.">{status}</Title>
      <ErrorNotice error={refreshError || todos.error} retry={refreshError ? () => void refresh() : todos.reload} />
      <Card title="Mentions" icon={AtSign} action={<div className="table-actions">
        <TabSearch label="Search mentions" value={draft} onChange={setDraft} />
        <div className="segments" role="group" aria-label="To-do status">
          {(['pending', 'done'] as const).map(status => <button key={status} type="button" aria-pressed={state === status} onClick={() => { setState(status); setPage(1); }}>{status === 'pending' ? 'Pending' : 'Done'}</button>)}
        </div>
      </div>}>
        {todos.data ? <><TodoList items={todos.data.items} onTodo={openActivity} emptyTitle={query ? 'No matching mentions' : undefined} />
          <Pager page={page} data={todos.data} onPage={setPage} /></> : !todos.error && <Pending />}
      </Card></>;
  }

  if (view === 'merges') return <><Title title="Merge Requests" detail="Merge requests you authored, were assigned to, or were asked to review.">{status}</Title>
    <div className="filter-bar">
      <div className="segments" role="group" aria-label="Merge request status">
        {mergeStates.map(state => <button key={state} type="button" aria-pressed={mergeState === state}
          onClick={() => { setPage(1); onMergeState(state); }}>{mergeStateLabels[state]}</button>)}
      </div>
      <TabSearch label="Search merge requests" value={draft} onChange={setDraft} />
      {direct && mergeState === 'opened' && <label className="checkbox"><input type="checkbox" checked={Boolean(failedCi)} onChange={event => {
        setPage(1); onCiFilter(event.target.checked);
      }} /> Failed CI only</label>}
      <div className="segments merge-filters" role="group" aria-label="Filter merge requests by role">
        {[undefined, ...mergeRoles].map(role => <button key={role ?? 'all'} type="button" aria-pressed={mergeRole === role}
          onClick={() => { setPage(1); onMergeRole(role); }}>{role ?? 'All'}</button>)}
      </div>
    </div>
    <ErrorNotice error={refreshError || merges.error} retry={refreshError ? () => void refresh() : merges.reload} />
    <Card title={mergeStateLabels[mergeState] + ' merge requests'} icon={GitPullRequest}>
      {merges.data ? <><MRList items={merges.data.items} onMerge={onItem} renderStatus={direct && mergeState === 'opened' ? mergeStatus : undefined}
        emptyTitle={mergeRole || query || failedCi ? 'No matching merge requests' : `No ${mergeStateLabels[mergeState].toLowerCase()} merge requests`} />
        {merges.data.partial ? <p className="loading-inline" role="status">Checking for more merge requests…</p> :
          <Pager page={page} data={merges.data} onPage={setPage} />}</> : !merges.error && <Pending />}
    </Card></>;

  const timelineError = direct ? activity.error : personal.error;
  const results = direct ? activity.data : data && timelinePage(data.timeline, page, timelineKind, query);
  return <><Title title="My Timeline" detail="Due dates and recent activity from your personal workspace.">{status}</Title>
    <ErrorNotice error={refreshError || timelineError} retry={refreshError ? () => void refresh() : direct ? activity.reload : personal.reload} /><Card title="Timeline" icon={CalendarDays}
      action={<div className="table-actions">
        <TabSearch label="Search timeline" value={draft} onChange={setDraft} />
        <div className="segments" role="group" aria-label="Timeline filter">{(['all', 'upcoming', 'activity'] as const).map(kind =>
          <button type="button" key={kind} aria-pressed={timelineKind === kind} onClick={() => { setTimelineKind(kind); setPage(1); }}>
            {kind === 'all' ? 'All' : kind === 'upcoming' ? 'Due dates' : 'Activity'}
          </button>)}</div>
      </div>}>
      {results ? <><Timeline items={results.items} onNavigate={onRecord} emptyTitle={query ? 'No matching timeline entries' : undefined} />
        <Pager page={page} data={results} onPage={setPage} /></> : !timelineError && <Pending />}
    </Card></>;
}

const managementDetails: Record<string, string> = {
  overview: 'Track what’s moving, what’s blocked, and what’s coming next.',
  roadmap: 'Plan initiatives and track related issues across projects.',
  workload: 'See open, overdue, and unassigned issues across the team.',
  analytics: 'Follow issue creation and closures over the last eight calendar weeks.',
  sprints: 'Assign issues and plan work with GitLab milestones.',
  milestones: 'Plan group and project milestones on a shared timeline.',
  dependencies: 'Explore issue relationships and manage blockers across projects.',
};

function Management({ view, group, groups, onGroup, go, onIssue, onRecord, revision, selectedEpic, onEpic, direct, tabs }: {
  view: View; group: Group; groups: Group[]; onGroup: (id: number) => void; go: (view: View) => void; onIssue: ShowIssue; revision: number;
  selectedEpic?: IssueRef; onEpic: (epic: Epic) => void; onRecord: ShowRecord;
  direct?: Viewer['direct'];
  tabs?: ReactNode;
}) {
  const [filters, setFilters] = useState<Filters>({});
  const [pool, setPool] = useState<ManagementOverview>();
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Issue>();
  const [showClosed, setShowClosed] = useState(false);
  const [draft, setDraft] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [creatingEpic, setCreatingEpic] = useState(false);
  const [milestoneRefresh, setMilestoneRefresh] = useState(0);
  const searchesIssues = view === 'workload' || view === 'dependencies' || view === 'analytics' || view === 'sprints';
  const filter = (update: Filters) => {
    setFilters(current => ({ ...current, ...update }));
    setPage(1);
    if (view === 'dependencies') setSelected(undefined);
  };
  useEffect(() => {
    if (!searchesIssues) return;
    const query = draft.trim() || undefined;
    if (query === filters.q) return;
    const timer = setTimeout(() => {
      setFilters(current => ({ ...current, q: query }));
      setPage(1);
      if (view === 'dependencies') setSelected(undefined);
    }, 200);
    return () => clearTimeout(timer);
  }, [draft, filters.q, searchesIssues, view]);

  const key = JSON.stringify([group.id, filters.project, filters.assignee, filters.milestone, filters.label, filters.q]);
  const needsOverview = view !== 'milestones' && !(direct && view === 'roadmap');
  const refreshInterval = direct ? 60_000 : 30_000;
  const data = useCachedResource<ManagementOverview>(`management:${key}`, publish => api.management(group.id, filters, false, publish),
    { enabled: needsOverview, revision, refreshInterval });
  const needsProjects = Boolean(direct) && view !== 'milestones';
  const projectOptions = useCachedResource<Project[]>(`projects:${group.id}`, publish => api.directProjects(group.id, publish),
    { enabled: needsProjects, revision });
  const projectsPending = !projectOptions.data && !projectOptions.error;
  const milestoneVersion = `${group.id}:${revision}:${milestoneRefresh}`;
  const catalog = useCachedResource(`milestones:${group.id}`, () => api.milestones(group.id, milestoneRefresh > 0),
    { enabled: view === 'milestones', revision: milestoneVersion });
  const epics = useCachedResource(`epics:${group.id}`, () => api.epics(group.id), { enabled: view === 'overview' || view === 'roadmap', revision, refreshInterval });
  const epic = useResource(`epic:${selectedEpic && issueKey(selectedEpic)}:${revision}`, () => api.epic(group.id, selectedEpic!), view === 'roadmap' && Boolean(selectedEpic),
    direct ? 0 : refreshInterval);
  const hasTable = view === 'sprints' || view === 'dependencies' || view === 'workload' && (filters.assignee !== undefined || Boolean(filters.q));
  const issues = useCachedResource<Page<Issue>>(`management-issues:${key}:${page}:${showClosed}:${view}`, (publish, signal) => api.managementIssues(group.id,
    { ...filters, state: hasTable && !showClosed && ['sprints', 'workload'].includes(view) ? 'opened' : undefined }, page, publish, signal),
    { enabled: hasTable, revision, refreshInterval });
  const indexingOverview = Boolean(direct && needsOverview && data.data?.sync.indexed && data.data.sync.state !== 'ready' && !data.error);
  const indexingIssues = Boolean(direct && hasTable && issues.data?.partial && !issues.error);
  const requestData = data.reload;
  const requestIssues = issues.reload;
  const loadingIndex = data.loading || issues.loading;
  useEffect(() => {
    if (loadingIndex || !(indexingOverview || indexingIssues)) return;
    const timer = setTimeout(() => {
      if (document.hidden) return;
      if (indexingOverview) requestData();
      if (indexingIssues) requestIssues();
    }, 3500);
    return () => clearTimeout(timer);
  }, [loadingIndex, indexingOverview, indexingIssues, requestData, requestIssues]);
  useEffect(() => { if (data.data && !filters.project && filters.assignee === undefined && filters.milestone === undefined && !filters.label && !filters.q) setPool(data.data); }, [data.data, filters]);
  useEffect(() => { if (data.denied) { setPool(undefined); setSelected(undefined); } }, [data.denied]);

  const refresh = async () => {
    if (view === 'milestones') { setMilestoneRefresh(value => value + 1); return; }
    setRefreshing(true); setRefreshError('');
    try {
      if (direct && view === 'roadmap') { await api.epics(group.id, true); projectOptions.reload(); }
      else { await api.management(group.id, filters, true); data.reload(); issues.reload(); }
      epics.reload(); epic.reload();
    }
    catch (value) { setRefreshError(errorMessage(value)); }
    finally { setRefreshing(false); }
  };
  const overview = needsOverview ? data.data : undefined;
  const projects = overview?.projects ?? pool?.projects ?? projectOptions.data ?? [];
  const people = (pool?.workload ?? overview?.workload ?? []).flatMap(row => row.person ? [row.person] : []);
  const milestones = pool?.milestones ?? overview?.milestones ?? [];
  const definition = managementNav.find(item => item.id === view);
  const title = view === 'overview' ? 'Management overview' : definition?.title ?? 'Management';
  const issueAction = (item: Issue) => onIssue(item, group);
  const refreshEpic = () => { epics.reload(); epic.reload(); };
  const matchingEpics = view === 'roadmap' ? epics.data?.filter(item => matchesTabQuery(draft, item.title, item.project, `#${item.iid}`)) : undefined;
  const sync = syncFor([
    ...(needsOverview ? [data] : []), ...(hasTable ? [issues] : []), ...(view === 'milestones' ? [catalog] : []),
    ...(view === 'overview' || view === 'roadmap' ? [epics] : []), ...(needsProjects ? [projectOptions] : []),
  ], refreshing);
  useRefreshShortcut(() => { if (!refreshing) void refresh(); });

  return <>
    <Title title={title} detail={managementDetails[view] ?? ''}>
      <SyncStatus loading={sync.loading || indexingOverview || indexingIssues || (!data.error && overview?.sync.state === 'loading')} error={refreshError || sync.error}
        updatedAt={overview?.sync.updatedAt ?? (overview?.sync.state === 'stale' ? undefined : sync.updatedAt)} stale={overview?.sync.state === 'stale'} />
      <Dropdown label="Management group" className="group-dropdown" icon={<Users size={16} aria-hidden="true" />} value={group.id}
        options={groups.map(item => ({ value: item.id, label: item.name }))} onChange={onGroup} />
      {view === 'roadmap' && (!direct || direct.writable) && <button className="button primary" type="button" disabled={!projects.length} onClick={() => setCreatingEpic(true)}><Plus size={16} /> New epic</button>}
      <button className="icon-button border" type="button" aria-label="Refresh management data" onClick={() => void refresh()} disabled={refreshing}><RefreshCw className={refreshing ? 'spin' : ''} size={16} /></button>
    </Title>
    {tabs}
    {view !== 'roadmap' && view !== 'milestones' && <div className="filter-bar">
      <Dropdown label="Filter by project" caption="Project" value={filters.project ?? ''} disabled={Boolean(direct) && projectsPending && !projects.length}
        options={[{ value: '', label: 'All projects' }, ...projects.map(project => ({ value: project.id, label: project.path }))]}
        onChange={project => filter({ project: project || undefined })} />
      <Dropdown label="Filter by assignee" caption="Assignee" value={filters.assignee ?? ''}
        options={[{ value: '', label: 'Everyone' }, { value: 0, label: 'Unassigned' }, ...people.map(person => ({ value: person.id, label: person.name }))]}
        onChange={assignee => filter({ assignee: assignee === '' ? undefined : assignee })} />
      <Dropdown label="Filter by milestone" caption="Milestone" value={filters.milestone ?? ''}
        options={[{ value: '', label: 'All milestones' }, { value: 0, label: 'No milestone' }, ...milestones.map(item => ({ value: item.id, label: item.title }))]}
        onChange={milestone => filter({ milestone: milestone === '' ? undefined : milestone })} />
      {searchesIssues && <TabSearch label="Search group issues" value={draft} onChange={setDraft} />}
    </div>}
    <ErrorNotice error={data.error ?? refreshError} retry={() => void refresh()} />
    {!overview && !data.error && needsOverview && !hasTable && <Pending />}
    {overview && view === 'overview' && <>
      <div className="stats">
        <Stat icon={CircleDot} tone="blue" label="Open issues" value={overview.sync.state === 'loading' ? undefined : overview.counts.open} detail="Across selected projects" onClick={() => go('sprints')} />
        <Stat icon={TriangleAlert} tone="orange" label="Overdue" value={overview.sync.state === 'loading' ? undefined : overview.counts.overdue} detail="Past their due date" onClick={() => go('workload')} />
        <Stat icon={Users} tone="purple" label="Unassigned" value={overview.sync.state === 'loading' ? undefined : overview.counts.unassigned} detail="Open issues without an owner" onClick={() => go('workload')} />
        <Stat icon={Layers3} tone="green" label="Epics" value={epics.data?.length} detail="Across the group" onClick={() => go('roadmap')} />
      </div>
      <div className="dashboard-grid">
        <Card title="Epics & Roadmaps" icon={Layers3} action={<TextLink onClick={() => go('roadmap')}>View roadmap</TextLink>}>
          <ErrorNotice error={epics.error} retry={epics.reload} />
          {epics.data && <EpicList epics={epics.data.slice(0, 5)} onEpic={onEpic} />}
        </Card>
        <Card title="Team Workload" icon={Users} action={<TextLink onClick={() => go('workload')}>View team</TextLink>}>
          <WorkloadList workload={overview.workload.slice(0, 6)} onPerson={id => filter({ assignee: id })} />
        </Card>
      </div>
      <Card title="Project Analytics" icon={Activity} action={<TextLink onClick={() => go('analytics')}>View analytics</TextLink>}>
        <ActivityChart weeks={overview.activity} medianDays={overview.medianDays} />
      </Card>
    </>}
    {view === 'roadmap' && <>
      <Card title="Roadmap" icon={Layers3} action={<TabSearch label="Search epics" value={draft} onChange={setDraft} />}>
        <ErrorNotice error={epics.error || projectOptions.error} retry={() => { epics.reload(); projectOptions.reload(); }} />
        {matchingEpics ? matchingEpics.length || !draft.trim() ? <EpicList epics={matchingEpics} onEpic={onEpic} selected={selectedEpic && issueKey(selectedEpic)} /> :
          <Empty icon={Layers3} title="No matching epics" /> : !epics.error && <Pending />}
      </Card>
      {selectedEpic && (!draft.trim() || matchingEpics?.some(item => issueKey(item) === issueKey(selectedEpic))) &&
        <Card title={epic.data?.epic.title ?? 'Epic issues'} icon={ListTodo}>
        <ErrorNotice error={epic.error} retry={epic.reload} />
        {epic.data ? <EpicMembers key={issueKey(selectedEpic)} group={group} detail={epic.data} onIssue={issueAction} onChange={refreshEpic}
          onDetails={() => onRecord({ kind: 'issue', projectId: selectedEpic.projectId, iid: selectedEpic.iid })} /> : !epic.error && <Pending />}
      </Card>}
      {creatingEpic && <CreateEpicDialog group={group} projects={projects} close={() => setCreatingEpic(false)} onCreate={created => {
        setCreatingEpic(false); onEpic(created); refreshEpic();
      }} />}
    </>}
    {overview && view === 'workload' && <Card title="Open issues by assignee" icon={Users}>
      <WorkloadList workload={overview.workload} onPerson={id => filter({ assignee: id })} />
    </Card>}
    {overview && view === 'analytics' && <Card title="Issue activity" icon={Activity}><ActivityChart weeks={overview.activity} medianDays={overview.medianDays} /></Card>}
    {view === 'milestones' && <MilestoneSchedule milestones={catalog.data} version={milestoneVersion} error={catalog.error} retry={catalog.reload} onOpen={onRecord} />}
    {hasTable && <div className={view === 'dependencies' ? 'dashboard-grid dependency-grid' : undefined}>
      <Card title={view === 'sprints' ? 'Sprint issues' : view === 'dependencies' ? 'Find an issue' : 'Matching issues'} icon={view === 'dependencies' ? Link2 : ListTodo}
        action={['sprints', 'workload'].includes(view) && <label className="checkbox"><input type="checkbox" checked={showClosed}
          onChange={event => { setShowClosed(event.target.checked); setPage(1); }} /> Include closed</label>}>
        <ErrorNotice error={issues.error} retry={issues.reload} />
        {issues.data ? <><IssueTable compact={view === 'dependencies'} issues={issues.data.items} onIssue={view === 'dependencies' ? setSelected : issueAction} />
          {issues.data.partial ? <p className="loading-inline" role="status">More issues are synchronizing…</p> :
            <Pager page={page} data={issues.data} onPage={setPage} />}</> : !issues.error && <Pending />}
      </Card>
      {view === 'dependencies' && <Card title="Relationships" icon={Link2}>{selected ? <DependencyPanel key={issueKey(selected)} group={group} issue={selected} onIssue={setSelected} onDevice={Boolean(direct)} /> :
        <Empty icon={Link2} title="Choose an issue" detail="Select an issue to see what it blocks and what it depends on." />}</Card>}
    </div>}
  </>;
}

const managementExtensions: Partial<Record<View, { basic: string; expanded: string }>> = {
  roadmap: { basic: 'Roadmap', expanded: 'Project breakdown' },
  workload: { basic: 'Workload', expanded: 'Capacity and progress' },
  analytics: { basic: 'Overview', expanded: 'Detailed reports' },
  milestones: { basic: 'Schedule', expanded: 'Progress and reports' },
  dependencies: { basic: 'Issue relationships', expanded: 'Project Gantt' },
};

function ManagementWorkspace({ viewer, view, group, groups, onGroup, onIssue, revision, afterChange, ...props }:
Parameters<typeof Management>[0] & { viewer: Viewer; afterChange: () => void }) {
  const base = viewer.gitlabUrl ?? '';
  const writable = viewer.direct?.writable ?? true;
  const basePreference = preferenceKey(viewer, `group:${group.id}`);
  const preference = basePreference + ':' + view;
  const [expanded, setExpanded] = usePreference(preference + ':expanded', false);
  const extended = managementExtensions[view];
  const tabs = extended && <div className="segmented workspace-tabs" aria-label={`${extended.basic} views`}>
    <button type="button" className={!expanded ? 'active' : ''} aria-pressed={!expanded} onClick={() => setExpanded(false)}>{extended.basic}</button>
    <button type="button" className={expanded ? 'active' : ''} aria-pressed={expanded} onClick={() => setExpanded(true)}>{extended.expanded}</button>
  </div>;
  const extra = view === 'sprints' || Boolean(extended && expanded);
  if (!extra) return <Management {...props} view={view} group={group} groups={groups} onGroup={onGroup} onIssue={onIssue} revision={revision} tabs={tabs} />;
  const open = (issue: Issue) => onIssue(issue, group);
  return <>
    <Title title={view === 'sprints' ? 'Sprint Planning' : managementNav.find(item => item.id === view)?.title ?? 'Management'}
      detail={view === 'sprints' ? 'Review and update issues across your GitLab projects.' : managementDetails[view] ?? ''}>
      <Dropdown label="Management group" className="group-dropdown" icon={<Users size={16} />} value={group.id}
        options={groups.map(item => ({ value: item.id, label: item.name }))} onChange={onGroup} />
    </Title>
    {tabs}
    {view === 'sprints' && <WorkPlanning group={group.id} base={base} preference={preference} writable={writable} revision={revision} open={open} afterChange={afterChange} />}
    {view === 'roadmap' && <ProjectDrafts group={group.id} base={base} preference={preference} writable={writable} ai={Boolean(viewer.workspaceAI)} revision={revision} open={open} afterChange={afterChange} />}
    {view === 'dependencies' && <DependencyGantt base={base} preference={preference} writable={writable} demo={isDemo} />}
    {(view === 'workload' || view === 'analytics' || view === 'milestones') && <WorkspaceReports group={group.id} preference={preference} revision={revision}
      initial={view === 'workload' ? 'team' : view === 'milestones' ? 'milestones' : 'trends'} ai={Boolean(viewer.workspaceAI)} base={base} open={open} />}
  </>;
}

function WorkspaceApp({ mode, switchMode }: { mode?: DesktopMode; switchMode?: () => void }) {
  const direct = mode === 'direct';
  const [viewer, setViewer] = useState<Viewer>();
  const [error, setError] = useState('');
  const [current, setCurrent] = useState(readLocation);
  const [groupId, setGroupId] = useState<number>();
  const [epicSelection, setEpicSelection] = useState<{ group: number; ref: IssueRef }>();
  const [mobile, setMobile] = useState(false);
  const [dialog, setDialog] = useState<'search' | 'settings'>();
  const [search, setSearch] = useState<{ seed: Pick<SavedSearch, 'q' | 'kind' | 'filters'>; revision: number }>({ seed: { q: '', filters: {} }, revision: 0 });
  const [history, setHistory] = useState<{ target: DetailRef; noteId?: number; group?: Group }[]>([]);
  const [item, setItem] = useState<Todo | MergeRequest>();
  const [revision, setRevision] = useState(0);
  const [cacheEpoch, setCacheEpoch] = useState(0);
  const [workspaceExport, setWorkspaceExport] = useState<{ message: string; error: boolean }>();
  const viewerRequest = useRef(0);
  const groupsResource = useResource<Group[]>(`groups:${viewer?.gitlabUrl}:${viewer?.user?.id}:${revision}`, api.directGroups,
    direct && Boolean(viewer?.user) && (current.space === 'management' || current.view === 'board' || current.view === 'search' || dialog === 'settings' || history.length > 0));

  const reloadViewer = async () => {
    const request = ++viewerRequest.current;
    try {
      const result = await api.viewer();
      if (request === viewerRequest.current) { setViewer(result); setError(''); }
    } catch (value) { if (request === viewerRequest.current) setError(errorMessage(value)); }
  };
  useEffect(() => { void reloadViewer(); }, []);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const finished = (event: Event) => {
      const result = (event as CustomEvent<{ message: string; error: boolean }>).detail;
      clearTimeout(timer);
      setWorkspaceExport(result);
      timer = setTimeout(() => setWorkspaceExport(undefined), 10_000);
    };
    window.addEventListener('prism-workspace-export', finished);
    return () => { clearTimeout(timer); window.removeEventListener('prism-workspace-export', finished); };
  }, []);
  useEffect(() => {
    if (viewer?.user) tableScale(viewer);
    const handleHash = () => setCurrent(readLocation());
    const handleExpiry = () => { setViewer(undefined); setHistory([]); setItem(undefined); setDialog(undefined); setEpicSelection(undefined); void reloadViewer(); };
    const handleKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const editable = event.target instanceof HTMLElement && event.target.matches('input, textarea, select, [contenteditable="true"]');
      let shortcuts = defaultShortcuts;
      try { if (viewer?.user) shortcuts = { ...defaultShortcuts, ...JSON.parse(localStorage.getItem(preferenceKey(viewer, 'shortcuts')) ?? '{}') }; }
      catch { /* Use the default shortcuts if settings could not be read. */ }
      const chord = shortcutChord(event);
      if (chord && chord === shortcuts.search) {
        event.preventDefault();
        setDialog(value => value === 'search' ? undefined : 'search');
      }
      if (chord && !editable && viewer?.user && chord === shortcuts.refresh) {
        event.preventDefault();
        const handled = !window.dispatchEvent(new CustomEvent('prism-workspace-refresh', { cancelable: true }));
        if (!handled) setRevision(value => value + 1);
      }
      if (chord && !editable && chord === shortcuts.back) { event.preventDefault(); window.history.back(); }
      if (chord && !editable && chord === shortcuts.forward) { event.preventDefault(); window.history.forward(); }
      if (chord && !editable && viewer?.user && (chord === shortcuts.larger || chord === shortcuts.smaller)) {
        event.preventDefault(); tableScale(viewer, chord === shortcuts.larger ? 5 : -5);
      }
    };
    window.addEventListener('hashchange', handleHash);
    window.addEventListener('keydown', handleKey);
    window.addEventListener('prism-session-expired', handleExpiry);
    return () => { window.removeEventListener('hashchange', handleHash); window.removeEventListener('keydown', handleKey); window.removeEventListener('prism-session-expired', handleExpiry); };
  }, [viewer]);
  const go = (view: View, space = current.space, { mergeState, mergeRole, failedCi }: MergeFilters = {}) => {
    const params = new URLSearchParams();
    if (mergeState && mergeState !== 'opened') params.set('state', mergeState);
    if (mergeRole) params.set('role', mergeRole);
    if (failedCi) params.set('ci', 'failed');
    const query = params.size ? '?' + params : '';
    location.hash = `${space}/${view}${query}`;
    setCurrent({ space, view, mergeState, mergeRole, failedCi }); setMobile(false); setDialog(undefined);
    window.scrollTo(0, 0);
  };
  const showAdvanced = (seed: Pick<SavedSearch, 'q' | 'kind' | 'filters'>) => {
    setSearch(previous => ({ seed, revision: previous.revision + 1 }));
    go('search', 'personal');
  };
  const failedReviews = () => go('merges', 'personal', { mergeRole: 'Review requested', failedCi: true });
  const logout = async () => {
    try { await api.logout(); setViewer(undefined); setDialog(undefined); setHistory([]); setItem(undefined); void reloadViewer(); }
    catch (value) { setError(errorMessage(value)); }
  };
  if (!viewer) return <main className="login-shell">{error || switchMode ? <div className="login-card"><Brand />
    {error ? <><Notice error>{error}</Notice><button className="button" type="button" onClick={() => void reloadViewer()}>Try again</button></> :
      <p className="loading-inline" role="status"><LoaderCircle size={16} /> Connecting…</p>}
    {error && direct && <button className="text-link" type="button" onClick={() => setViewer({ user: null, groups: [], personalToken: false, gitlabUrl: null })}>Use a different GitLab connection</button>}
    {switchMode && <button className="text-link" type="button" onClick={switchMode}>{direct ? 'Connect through Prism server' : 'Connect directly to GitLab'}</button>}
    {error && <SignInHelpLauncher initial={direct ? 'token' : desktop ? 'pair' : 'web'} />}
  </div> : <Pending />}</main>;
  if (!viewer.user) return direct
    ? <DirectLogin gitlabUrl={viewer.gitlabUrl} onLogin={reloadViewer} switchMode={switchMode} connectionError={error} />
    : <Login gitlabUrl={viewer.gitlabUrl} onLogin={() => void reloadViewer()} switchMode={switchMode} />;
  const groups = direct ? groupsResource.data ?? [] : viewer.groups;
  const group = groups.find(value => value.id === groupId) ?? groups[0];
  const recordGroup = direct && current.space === 'personal' ? groups.find(value => value.id === 0) ?? group : group;
  const openRecord: ShowRecord = (target, noteId) => { setItem(undefined); setHistory([{ target, noteId, group: recordGroup }]); };
  const showIssue: ShowIssue = (value, scope) => {
    setItem(undefined);
    setHistory([{ target: { kind: 'issue', projectId: value.projectId, iid: value.iid }, group: scope ?? recordGroup }]);
  };
  const showItem: ShowItem = value => {
    if ('author' in value && value.ref) { openRecord(value.ref, value.noteId); return; }
    if ('roles' in value && value.projectId) { openRecord({ kind: 'merge_request', projectId: value.projectId, iid: value.iid }); return; }
    setItem(value);
  };
  const record = history.at(-1);
  const detailNavigation = {
    close: () => setHistory([]),
    back: history.length > 1 ? () => setHistory(stack => stack.slice(0, -1)) : undefined,
    onNavigate: (target: DetailRef) => setHistory(stack => [...stack, { target, group: record?.group ?? group }]),
    onChange: () => setRevision(value => value + 1),
  };
  const openSettings = () => { setMobile(false); setDialog('settings'); };

  const afterChange = () => setRevision(value => value + 1);
  const personalPreference = preferenceKey(viewer, 'personal');

  const shell = <NotificationProvider key={personalPreference}><DesktopNotificationProvider account={personalPreference} viewerId={viewer.user.id} direct={direct} connectionVersion={cacheEpoch}
    inboxOpen={current.space === 'personal' && current.view === 'inbox'}
    onOpen={({ ref, noteId }) => {
      go('inbox', 'personal');
      if (ref) openRecord(ref, noteId);
      else { setHistory([]); setItem(undefined); }
    }}><MentionProvider viewer={viewer.user} gitlabUrl={viewer.gitlabUrl}><div className="app-shell">
    <Sidebar current={current} user={viewer.user} go={go} settings={openSettings} mobile={mobile} close={() => setMobile(false)} connected={!error} />
    <div className="workspace-shell">
      <Header current={current} user={viewer.user} go={go} search={() => setDialog('search')} settings={openSettings} menu={() => setMobile(true)} />
      <main className="workspace-content" id="workspace">
        {error && <ErrorNotice error={error} retry={() => void reloadViewer()} />}
        <WorkspaceResourceCache key={`${personalPreference}:${cacheEpoch}`}>
        <Suspense fallback={<Pending />}>
        {current.space === 'personal' ? current.view === 'search' && desktopIndexEnabled() ? <>
          <Title title="Search GitLab" detail="Find work and discussions across your projects." />
          <SearchView key={personalPreference + ':' + search.revision} seed={search.seed} groups={groups} preference={personalPreference}
            onFailedReviews={failedReviews} onSelect={hit => openRecord({ kind: hit.parent, projectId: hit.projectId, iid: hit.iid }, hit.noteId ?? undefined)} />
        </> : current.view === 'board' ? <>
          <Title title="Work Item Board" detail="Browse and filter GitLab issues by status." />
          <PersonalBoard key={personalPreference} groups={groups} preference={personalPreference + ':board'} revision={revision} open={showIssue} />
        </> : current.view === 'inbox' ? <>
          <Title title="Activity Inbox" detail={direct ? 'Your GitLab to-dos and discussions.' : 'GitLab To-dos that need your attention.'} />
          <ActivityInbox preference={personalPreference} revision={revision} direct={direct} onTodo={showItem} />
        </> : current.view === 'notifications' ? <>
          <Title title="GitLab Notifications" detail={desktop ? 'Manage desktop alerts and GitLab project email settings.' : 'Manage GitLab project email settings.'} />
          <DesktopNotificationSettings account={personalPreference} />
          <NotificationProjects writable={viewer.direct?.writable ?? true} />
        </> : <Personal key={`${viewer.gitlabUrl}:${viewer.user.id}:${current.view}`} view={current.view} user={viewer.user} go={go}
          mergeState={current.mergeState} mergeRole={current.mergeRole} failedCi={current.failedCi}
          onMergeState={mergeState => go('merges', 'personal', { mergeState, mergeRole: current.mergeRole, failedCi: mergeState === 'opened' && current.failedCi })}
          onMergeRole={mergeRole => go('merges', 'personal', { mergeState: current.mergeState, mergeRole, failedCi: current.failedCi })}
          onCiFilter={failedCi => go('merges', 'personal', { mergeRole: current.mergeRole, failedCi })}
          onIssue={showIssue} onItem={showItem} onRecord={openRecord} revision={revision} direct={direct} /> :
          group ? <ManagementWorkspace viewer={viewer} afterChange={afterChange} key={`${viewer.gitlabUrl}:${viewer.user.id}:${group.id}:${current.view}`} view={current.view} group={group} groups={groups} onGroup={setGroupId} go={go} onIssue={showIssue} onRecord={openRecord} revision={revision} direct={viewer.direct}
            selectedEpic={epicSelection?.group === group.id ? epicSelection.ref : undefined} onEpic={epic => {
              setEpicSelection({ group: group.id, ref: epic });
              if (current.view !== 'roadmap') go('roadmap');
            }} /> :
            <><Title title="Management Workspace" detail="Plan work across your GitLab groups." /><Card title="Groups" icon={Users}>
              {direct && !groupsResource.data ? groupsResource.error ? <ErrorNotice error={groupsResource.error} retry={groupsResource.reload} /> : <Pending /> :
                <Empty icon={Users} title="No configured groups are visible" detail="Ask your Prism administrator to configure a GitLab group your account can access." />}
            </Card></>}
        </Suspense>
        </WorkspaceResourceCache>
      </main>
    </div>
    <Suspense fallback={<Modal title="Loading…" close={() => { setHistory([]); setItem(undefined); setDialog(undefined); }}><Pending /></Modal>}>
    {record && (record.target.kind === 'milestone' ?
      <MilestoneDialog key={JSON.stringify(record.target)} target={record.target} {...detailNavigation} /> :
      <WorkDialog key={JSON.stringify([record.target, record.noteId])} target={record.target} noteId={record.noteId} group={record.group ?? recordGroup}
        viewerId={viewer.user.id} direct={direct} preference={personalPreference} {...detailNavigation} />)}
    {dialog === 'search' && <GlobalSearchDialog direct={direct} preference={personalPreference} onAdvanced={showAdvanced} onFailedReviews={failedReviews} close={() => setDialog(undefined)} onSelect={hit => openRecord({ kind: hit.parent, projectId: hit.projectId, iid: hit.iid }, hit.noteId ?? undefined)} />}
    {dialog === 'settings' && <SettingsDialog viewer={{ ...viewer, groups }} activeGroup={group} preference={personalPreference} close={() => setDialog(undefined)}
      signInHelp={<SignInHelpLauncher initial={direct ? viewer.direct?.oauth ? 'oauth' : 'token' : desktop ? 'pair' : 'web'} />} onChange={async () => {
      if (direct) { setHistory([]); setItem(undefined); setEpicSelection(undefined); }
      await reloadViewer(); setCacheEpoch(n => n + 1); setRevision(n => n + 1);
    }} onLogout={() => void logout()} switchMode={switchMode} />}
    {item && <ItemDialog item={item} close={() => setItem(undefined)} />}
    </Suspense>
    {workspaceExport && <div className="workspace-export-status"><Notice error={workspaceExport.error}>{workspaceExport.message}</Notice></div>}
  </div></MentionProvider></DesktopNotificationProvider></NotificationProvider>;
  return direct ? <InboxSnoozeProvider key={personalPreference} account={personalPreference} viewer={viewer.user.id}>{shell}</InboxSnoozeProvider> : shell;
}

function DesktopApp() {
  const [mode, setMode] = useState<DesktopMode>();
  const [hasServer, setHasServer] = useState(false);
  const [error, setError] = useState('');

  const choose = (next: DesktopMode) => {
    api.setDesktopMode(next);
    localStorage.setItem('prism-desktop-mode', next);
    setMode(next);
  };
  const load = async () => {
    setError('');
    try {
      const preferred = localStorage.getItem('prism-desktop-mode');
      if (preferred !== 'server') api.prepareDirect();
      const info = await api.desktopInfo();
      setHasServer(Boolean(info.server));
      choose(info.server && preferred === 'server' ? 'server' : 'direct');
    } catch (value) { setError(errorMessage(value)); }
  };
  useEffect(() => { void load(); }, []);
  if (!mode) return <main className="login-shell">{error ? <div className="login-card"><Brand /><Notice error>{error}</Notice>
    <button className="button" type="button" onClick={() => void load()}>Try again</button>
    <SignInHelpLauncher initial="token" />
  </div> : <Pending />}</main>;
  return <WorkspaceApp key={mode} mode={mode} switchMode={hasServer ? () => choose(mode === 'direct' ? 'server' : 'direct') : undefined} />;
}

export function App() {
  return desktop ? <DesktopApp /> : <WorkspaceApp />;
}
