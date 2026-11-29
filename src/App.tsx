import { Activity, AtSign, Bell, CalendarDays, ChevronDown, ChevronRight, CircleDot, CircleHelp, Code2, GitPullRequest, Inbox, Layers3, LayoutGrid, Link2, ListTodo, LoaderCircle, Menu, RefreshCw, Search, Settings, TriangleAlert, Users } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api, ApiError, desktop, isDemo } from './api.ts';
import type { DesktopMode } from './api.ts';
import { DependencyPanel, IssueDialog, ItemDialog, SearchDialog, SettingsDialog } from './dialogs.tsx';
import type { Filters, Group, Issue, ManagementOverview, MergeRequest, Person, Todo, Viewer } from './model.ts';
import { issueKey } from './model.ts';
import { ActivityChart, Avatar, Brand, Card, Empty, EpicList, errorMessage, IssueTable, MRList, Notice, Pager, relative, Stat, TextLink, Timeline, TodoList, WorkloadList } from './ui.tsx';

const personalNav = [
  { id: 'overview', title: 'Overview', icon: LayoutGrid },
  { id: 'issues', title: 'My Issues', icon: CircleDot },
  { id: 'mentions', title: 'My Mentions', icon: AtSign },
  { id: 'merges', title: 'Merge Requests', icon: GitPullRequest },
  { id: 'timeline', title: 'My Timeline', icon: CalendarDays },
  { id: 'inbox', title: 'Activity Inbox', icon: Inbox },
] as const;

const managementNav = [
  { id: 'overview', title: 'Overview', icon: LayoutGrid },
  { id: 'roadmap', title: 'Epics & Roadmaps', icon: Layers3 },
  { id: 'workload', title: 'Team Workload', icon: Users },
  { id: 'analytics', title: 'Project Analytics', icon: Activity },
  { id: 'sprints', title: 'Sprint Planning', icon: CalendarDays },
  { id: 'dependencies', title: 'Dependencies', icon: Link2 },
] as const;

type Space = 'personal' | 'management';
type View = typeof personalNav[number]['id'] | typeof managementNav[number]['id'];
type Location = { space: Space; view: View };
const navigation = (space: Space) => space === 'personal' ? personalNav : managementNav;
const spaceTitle = (space: Space) => space === 'personal' ? 'Personal' : 'Management';

function readLocation(personalOnly = false): Location {
  const [spaceHash, viewHash] = location.hash.slice(1).split('/');
  const space: Space = !personalOnly && spaceHash === 'management' ? 'management' : 'personal';
  return { space, view: navigation(space).find(item => item.id === viewHash)?.id ?? 'overview' };
}

function useResource<T>(key: string, load: () => Promise<T>, enabled = true) {
  const [value, setValue] = useState<{ key: string; data?: T; error?: string; denied?: boolean }>({ key });
  const [version, setVersion] = useState(0);
  const loader = useRef(load);
  loader.current = load;
  useEffect(() => {
    let active = true;
    if (enabled) loader.current().then(data => {
      if (active) setValue({ key, data });
    }).catch(error => {
      const denied = error instanceof ApiError && [401, 403, 404].includes(error.status);
      if (active) setValue(previous => ({ key, data: previous.key === key && !denied ? previous.data : undefined, error: errorMessage(error), denied }));
    });
    return () => { active = false; };
  }, [key, version, enabled]);
  return {
    data: value.key === key ? value.data : undefined,
    error: value.key === key ? value.error : undefined,
    denied: value.key === key && value.denied,
    reload: () => setVersion(n => n + 1),
  };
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
    {gitlabUrl && <button className="text-link" type="button" disabled={busy} onClick={() => void update(true)}>Remove saved GitLab connection</button>}
    {switchMode && <button className="text-link" type="button" disabled={busy} onClick={switchMode}>Connect through Prism server</button>}
  </div></main>;
}

const fullDate = new Intl.DateTimeFormat('en', { weekday: 'long', month: 'long', day: 'numeric' });

function Sidebar({ current, user, go, settings, mobile, close, connected, personalOnly }: {
  current: Location; user: Person; go: (view: View, space?: Space) => void; settings: () => void; mobile: boolean; close: () => void; connected: boolean; personalOnly: boolean;
}) {
  const [spaceMenu, setSpaceMenu] = useState(false);
  const ModeIcon = current.space === 'personal' ? Code2 : LayoutGrid;
  return <>
    {mobile && <button className="sidebar-shade" type="button" aria-label="Close navigation" onClick={close} />}
    <aside className={`sidebar ${mobile ? 'sidebar-open' : ''}`}>
      <button className="brand-button" type="button" onClick={() => go('overview')} aria-label="Prism overview"><Brand /></button>
      <div className="workspace-switch">
        {personalOnly ? <div className="mode-button static-mode"><span className="workspace-icon"><Code2 size={18} /></span>
          <span><strong>Personal Workspace</strong><small>Direct GitLab connection</small></span>
        </div> : <button className="mode-button" type="button" onClick={() => setSpaceMenu(value => !value)} aria-expanded={spaceMenu}>
          <span className="workspace-icon"><ModeIcon size={18} /></span>
          <span><strong>{spaceTitle(current.space)} Workspace</strong><small>{current.space === 'personal' ? 'Developer view' : 'Team planning'}</small></span>
          <ChevronDown size={15} className="muted" />
        </button>}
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
  return <header className="topbar">
    <button className="icon-button mobile-menu" type="button" aria-label="Open navigation" onClick={menu}><Menu size={20} /></button>
    <div className="breadcrumbs"><button type="button" onClick={() => go('overview')}>{spaceTitle(current.space)}</button><ChevronRight size={13} /><span>{navigation(current.space).find(item => item.id === current.view)?.title}</span></div>
    <div className="header-actions">
      <button className="search-trigger" type="button" onClick={search} aria-label="Search issues"><Search size={16} /><span>Search issues...</span><kbd>{navigator.platform.includes('Mac') ? '⌘' : 'Ctrl'} K</kbd></button>
      <button className="icon-button notification" type="button" onClick={() => go('inbox', 'personal')} aria-label="Activity inbox"><Bell size={18} /></button>
      <span className="header-divider" />
      <button className="account" type="button" onClick={settings} aria-label={user.name + ' settings'}><Avatar user={user} small /><span>{user.name}</span><ChevronDown size={14} /></button>
    </div>
  </header>;
}

type ShowIssue = (issue: Issue, group?: Group) => void;
type ShowItem = (item: Todo | MergeRequest) => void;

function Personal({ view, user, go, onIssue, onItem, revision }: {
  view: View; user: Person; go: (view: View) => void; onIssue: ShowIssue; onItem: ShowItem; revision: number;
}) {
  const [page, setPage] = useState(1);
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  const [state, setState] = useState<'pending' | 'done'>('pending');
  const [timelineKind, setTimelineKind] = useState<'all' | 'upcoming' | 'activity'>('all');
  const [refreshError, setRefreshError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => { setPage(1); setQuery(draft.trim()); }, 200);
    return () => clearTimeout(timer);
  }, [draft]);
  const personal = useResource(`personal:${revision}`, api.personal, view === 'overview' || view === 'timeline');
  const issues = useResource(`personal-issues:${page}:${query}:${revision}`, () => api.personalIssues(page, query), view === 'issues');
  const todos = useResource(`personal-${view}:${state}:${page}:${revision}`,
    () => api.todos(view === 'mentions' ? 'mentions' : 'inbox', state, page), view === 'mentions' || view === 'inbox');
  const merges = useResource(`personal-merges:${page}:${revision}`, () => api.merges(page), view === 'merges');
  const data = personal.data;
  const refresh = async () => {
    setRefreshing(true); setRefreshError('');
    try { await api.personal(true); personal.reload(); }
    catch (error) { setRefreshError(errorMessage(error)); }
    finally { setRefreshing(false); }
  };
  if (view === 'overview') return <>
    <Title title={`Welcome back, ${user.name.split(' ')[0]}`} detail="Here’s what needs your attention across GitLab.">
      <div className="date-chip"><CalendarDays size={16} />{fullDate.format(new Date())}</div>
      <button className="icon-button border" type="button" aria-label="Refresh personal workspace" disabled={refreshing} onClick={() => void refresh()}><RefreshCw className={refreshing ? 'spin' : ''} size={16} /></button>
    </Title>
    <ErrorNotice error={personal.error ?? refreshError} retry={() => void refresh()} />
    {!data && !personal.error && <Pending />}
    {data && <>
      <div className="stats">
        <Stat icon={CircleDot} tone="blue" label="Assigned to me" value={data.counts.issues} detail="Open issues" onClick={() => go('issues')} />
        <Stat icon={AtSign} tone="purple" label="New mentions" value={data.counts.mentions} detail="Pending GitLab To-dos" onClick={() => go('mentions')} />
        <Stat icon={GitPullRequest} tone="green" label="Review requests" value={data.counts.reviews} detail="Open merge requests" onClick={() => go('merges')} />
        <Stat icon={TriangleAlert} tone="orange" label="Overdue" value={data.counts.overdue} detail="Issues past their due date" onClick={() => go('timeline')} />
      </div>
      <div className="dashboard-grid">
        <Card title="My Issues" icon={CircleDot} action={<TextLink onClick={() => go('issues')}>View all issues</TextLink>}>
          <IssueTable issues={data.issues.slice(0, 5)} onIssue={onIssue} compact />
        </Card>
        <Card title="Recent Mentions" icon={AtSign} action={<TextLink onClick={() => go('mentions')}>View all</TextLink>}>
          <TodoList items={data.mentions.slice(0, 3)} onTodo={onItem} compact />
        </Card>
      </div>
      <div className="dashboard-grid bottom-grid">
        <Card title="My Timeline" icon={CalendarDays} action={<TextLink onClick={() => go('timeline')}>Full timeline</TextLink>}>
          <Timeline items={data.timeline.slice(0, 3)} />
        </Card>
        <Card title="Review Queue" icon={GitPullRequest} action={<TextLink onClick={() => go('merges')}>View all</TextLink>}>
          <MRList items={data.reviews.slice(0, 2)} onMerge={onItem} />
        </Card>
      </div>
    </>}
  </>;

  if (view === 'issues') return <><Title title="My Issues" detail="Open issues assigned to you across GitLab." />
    <ErrorNotice error={issues.error} retry={issues.reload} /><Card title="Assigned to me" icon={CircleDot}
      action={<label className="search-input inline"><Search size={16} /><input placeholder="Find an issue" aria-label="Filter my issues" value={draft} onChange={event => setDraft(event.target.value)} /></label>}>
      {issues.data ? <><IssueTable issues={issues.data.items} onIssue={onIssue} /><Pager page={page} data={issues.data} onPage={setPage} /></> : !issues.error && <Pending />}
    </Card></>;

  if (view === 'mentions' || view === 'inbox') {
    const mentions = view === 'mentions';
    return <><Title title={mentions ? 'My Mentions' : 'Activity Inbox'} detail={mentions ? 'Mentions available in your GitLab To-do history.' : 'GitLab To-dos that need your attention.'} />
      <ErrorNotice error={todos.error} retry={todos.reload} />
      <Card title={mentions ? 'Mentions' : 'To-dos'} icon={mentions ? AtSign : Inbox} action={<div className="segments" aria-label="To-do status">
        {(['pending', 'done'] as const).map(status => <button key={status} type="button" aria-pressed={state === status} onClick={() => { setState(status); setPage(1); }}>{status === 'pending' ? 'Pending' : 'Done'}</button>)}
      </div>}>
        {todos.data ? <><TodoList items={todos.data.items} onTodo={onItem} /><Pager page={page} data={todos.data} onPage={setPage} /></> : !todos.error && <Pending />}
      </Card></>;
  }

  if (view === 'merges') return <><Title title="Merge Requests" detail="Open merge requests you authored, own, or were asked to review." />
    <ErrorNotice error={merges.error} retry={merges.reload} /><Card title="Open merge requests" icon={GitPullRequest}>
      {merges.data ? <><MRList items={merges.data.items} onMerge={onItem} /><Pager page={page} data={merges.data} onPage={setPage} /></> : !merges.error && <Pending />}
    </Card></>;

  return <><Title title="My Timeline" detail="Due dates and recent activity from your personal workspace." />
    <ErrorNotice error={personal.error} retry={personal.reload} /><Card title="Timeline" icon={CalendarDays}
      action={<div className="segments" aria-label="Timeline filter">{(['all', 'upcoming', 'activity'] as const).map(kind => <button type="button" key={kind} aria-pressed={timelineKind === kind} onClick={() => setTimelineKind(kind)}>{kind === 'all' ? 'All' : kind === 'upcoming' ? 'Due dates' : 'Activity'}</button>)}</div>}>
      {data ? <Timeline items={data.timeline.filter(item => timelineKind === 'all' || ((item.kind === 'issue' || item.kind === 'milestone') === (timelineKind === 'upcoming')))} /> : !personal.error && <Pending />}
    </Card></>;
}

const managementDetails: Record<string, string> = {
  overview: 'Track what’s moving, what’s blocked, and what’s coming next.',
  roadmap: 'Plan larger initiatives across projects using GitLab labels and milestones.',
  workload: 'See open, overdue, and unassigned issues across the team.',
  analytics: 'Follow issue creation and closures over the last eight calendar weeks.',
  sprints: 'Assign issues and plan work with GitLab milestones.',
  dependencies: 'Explore issue relationships and manage blockers across projects.',
};

function Management({ view, group, groups, onGroup, go, onIssue, revision }: {
  view: View; group: Group; groups: Group[]; onGroup: (id: number) => void; go: (view: View) => void; onIssue: ShowIssue; revision: number;
}) {
  const [filters, setFilters] = useState<Filters>({});
  const [pool, setPool] = useState<ManagementOverview>();
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Issue>();
  const [showClosed, setShowClosed] = useState(false);
  const [draft, setDraft] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const filter = (update: Filters) => {
    setFilters(current => ({ ...current, ...update }));
    setPage(1);
    if (view === 'dependencies') setSelected(undefined);
  };
  useEffect(() => {
    const timer = setTimeout(() => {
      setFilters(current => ({ ...current, q: draft.trim() || undefined }));
      setPage(1);
    }, 200);
    return () => clearTimeout(timer);
  }, [draft]);

  const key = `${group.id}:${JSON.stringify(filters)}:${revision}`;
  const data = useResource(key, () => api.management(group.id, filters));
  const hasTable = view === 'sprints' || view === 'dependencies' || Boolean(filters.label) || filters.assignee !== undefined && view === 'workload';
  const issues = useResource(`list:${key}:${page}:${showClosed}:${view}`, () => api.managementIssues(group.id, { ...filters, state: hasTable && !showClosed && ['sprints', 'workload'].includes(view) ? 'opened' : undefined }, page), hasTable);
  const requestData = data.reload;
  const requestIssues = issues.reload;
  useEffect(() => {
    const interval = setInterval(() => { requestData(); requestIssues(); }, 30_000);
    return () => clearInterval(interval);
  }, [group.id, key]);
  useEffect(() => { if (data.data && !filters.project && filters.assignee === undefined && filters.milestone === undefined && !filters.label && !filters.q) setPool(data.data); }, [data.data, filters]);
  useEffect(() => { if (data.denied) { setPool(undefined); setSelected(undefined); } }, [data.denied]);

  const refresh = async () => {
    setRefreshing(true); setRefreshError('');
    try { await api.management(group.id, filters, true); data.reload(); issues.reload(); }
    catch (value) { setRefreshError(errorMessage(value)); }
    finally { setRefreshing(false); }
  };
  const overview = data.data;
  const projects = overview?.projects ?? pool?.projects ?? [];
  const people = (pool?.workload ?? overview?.workload ?? []).flatMap(row => row.person ? [row.person] : []);
  const milestones = pool?.milestones ?? overview?.milestones ?? [];
  const definition = managementNav.find(item => item.id === view);
  const title = view === 'overview' ? 'Management overview' : definition?.title ?? 'Management';
  const issueAction = (item: Issue) => onIssue(item, group);

  return <>
    <Title title={title} detail={managementDetails[view] ?? ''}>
      <label className="select-chip"><Users size={16} /><select aria-label="Management group" value={group.id} onChange={event => onGroup(Number(event.target.value))}>{groups.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label>
      <button className="icon-button border" type="button" aria-label="Refresh management data" onClick={() => void refresh()} disabled={refreshing}><RefreshCw className={refreshing ? 'spin' : ''} size={16} /></button>
    </Title>
    <div className="filter-bar">
      <label>Project <select aria-label="Filter by project" value={filters.project ?? ''} onChange={event => filter({ project: Number(event.target.value) || undefined })}><option value="">All projects</option>{projects.map(project => <option value={project.id} key={project.id}>{project.path}</option>)}</select></label>
      <label>Assignee <select aria-label="Filter by assignee" value={filters.assignee ?? ''} onChange={event => filter({ assignee: event.target.value === '' ? undefined : Number(event.target.value) })}><option value="">Everyone</option><option value={0}>Unassigned</option>{people.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}</select></label>
      <label>Milestone <select aria-label="Filter by milestone" value={filters.milestone ?? ''} onChange={event => filter({ milestone: event.target.value === '' ? undefined : Number(event.target.value) })}><option value="">All milestones</option><option value={0}>No milestone</option>{milestones.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}</select></label>
      <span className="sync-time"><i className={`connection-dot ${overview?.sync.state === 'ready' ? '' : 'offline'}`} />{overview?.sync.updatedAt ? `Synced ${relative(overview.sync.updatedAt)}` : 'Waiting for sync'}</span>
    </div>
    <ErrorNotice error={data.error ?? refreshError} retry={() => void refresh()} />
    {overview?.sync.state === 'stale' && <Notice>Showing the last synchronized data. A refresh is in progress.</Notice>}
    {overview?.sync.state === 'loading' && <Notice>GitLab data is loading. This view updates automatically.</Notice>}
    {!overview && !data.error && <Pending />}
    {overview && view === 'overview' && <>
      <div className="stats">
        <Stat icon={CircleDot} tone="blue" label="Open issues" value={overview.counts.open} detail="Across selected projects" onClick={() => go('sprints')} />
        <Stat icon={TriangleAlert} tone="orange" label="Overdue" value={overview.counts.overdue} detail="Past their due date" onClick={() => go('workload')} />
        <Stat icon={Users} tone="purple" label="Unassigned" value={overview.counts.unassigned} detail="Open issues without an owner" onClick={() => go('workload')} />
        <Stat icon={Layers3} tone="green" label="Epics" value={overview.epics.length} detail="Labeled initiatives" onClick={() => go('roadmap')} />
      </div>
      <div className="dashboard-grid">
        <Card title="Epics & Roadmaps" icon={Layers3} action={<TextLink onClick={() => go('roadmap')}>View roadmap</TextLink>}>
          <EpicList epics={overview.epics.slice(0, 5)} onEpic={label => filter({ label })} />
        </Card>
        <Card title="Team Workload" icon={Users} action={<TextLink onClick={() => go('workload')}>View team</TextLink>}>
          <WorkloadList workload={overview.workload.slice(0, 6)} onPerson={id => filter({ assignee: id })} />
        </Card>
      </div>
      <Card title="Project Analytics" icon={Activity} action={<TextLink onClick={() => go('analytics')}>View analytics</TextLink>}>
        <ActivityChart weeks={overview.activity} medianDays={overview.medianDays} />
      </Card>
    </>}
    {overview && view === 'roadmap' && <Card title="Roadmap" icon={Layers3} action={filters.label && <button type="button" className="button small-button" onClick={() => filter({ label: undefined })}>Show all epics</button>}>
      <EpicList epics={overview.epics} onEpic={label => filter({ label })} />
    </Card>}
    {overview && view === 'workload' && <Card title="Open issues by assignee" icon={Users}>
      <WorkloadList workload={overview.workload} onPerson={id => filter({ assignee: id })} />
    </Card>}
    {overview && view === 'analytics' && <Card title="Issue activity" icon={Activity}><ActivityChart weeks={overview.activity} medianDays={overview.medianDays} /></Card>}
    {hasTable && <div className={view === 'dependencies' ? 'dashboard-grid dependency-grid' : undefined}>
      <Card title={view === 'sprints' ? 'Sprint issues' : view === 'dependencies' ? 'Find an issue' : filters.label ?? 'Matching issues'} icon={view === 'dependencies' ? Link2 : ListTodo}
        action={<div className="table-actions">{['sprints', 'workload'].includes(view) && <label className="checkbox"><input type="checkbox" checked={showClosed} onChange={event => { setShowClosed(event.target.checked); setPage(1); }} /> Include closed</label>}
          <label className="search-input inline"><Search size={16} /><input placeholder="Search issues" aria-label="Filter group issues" value={draft} onChange={event => setDraft(event.target.value)} /></label></div>}>
        <ErrorNotice error={issues.error} retry={issues.reload} />
        {issues.data ? <><IssueTable compact={view === 'dependencies'} issues={issues.data.items} onIssue={view === 'dependencies' ? setSelected : issueAction} />
          <Pager page={page} data={issues.data} onPage={setPage} /></> : !issues.error && <Pending />}
      </Card>
      {view === 'dependencies' && <Card title="Relationships" icon={Link2}>{selected ? <DependencyPanel key={issueKey(selected)} group={group} issue={selected} onIssue={setSelected} /> :
        <Empty icon={Link2} title="Choose an issue" detail="Select an issue to see what it blocks and what it depends on." />}</Card>}
    </div>}
  </>;
}

function WorkspaceApp({ mode, switchMode }: { mode?: DesktopMode; switchMode?: () => void }) {
  const personalOnly = mode === 'direct';
  const [viewer, setViewer] = useState<Viewer>();
  const [error, setError] = useState('');
  const [current, setCurrent] = useState(() => readLocation(personalOnly));
  const [groupId, setGroupId] = useState<number>();
  const [mobile, setMobile] = useState(false);
  const [dialog, setDialog] = useState<'search' | 'settings'>();
  const [issue, setIssue] = useState<{ issue: Issue; group?: Group }>();
  const [item, setItem] = useState<Todo | MergeRequest>();
  const [revision, setRevision] = useState(0);

  const reloadViewer = async () => {
    try { setViewer(await api.viewer()); setError(''); }
    catch (value) { setError(errorMessage(value)); }
  };
  useEffect(() => { void reloadViewer(); }, []);
  useEffect(() => {
    const handleHash = () => setCurrent(readLocation(personalOnly));
    const handleExpiry = () => { setIssue(undefined); setItem(undefined); setDialog(undefined); void reloadViewer(); };
    const handleKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setDialog(value => value === 'search' ? undefined : 'search');
      }
    };
    window.addEventListener('hashchange', handleHash);
    window.addEventListener('keydown', handleKey);
    window.addEventListener('prism-session-expired', handleExpiry);
    return () => { window.removeEventListener('hashchange', handleHash); window.removeEventListener('keydown', handleKey); window.removeEventListener('prism-session-expired', handleExpiry); };
  }, []);
  const go = (view: View, space = current.space) => {
    location.hash = `${space}/${view}`;
    setCurrent({ space, view }); setMobile(false); setDialog(undefined);
    window.scrollTo(0, 0);
  };
  const logout = async () => {
    try { await api.logout(); setDialog(undefined); void reloadViewer(); }
    catch (value) { setError(errorMessage(value)); }
  };
  if (!viewer) return <main className="login-shell">{error || switchMode ? <div className="login-card"><Brand />
    {error ? <><Notice error>{error}</Notice><button className="button" type="button" onClick={() => void reloadViewer()}>Try again</button></> :
      <p className="loading-inline" role="status"><LoaderCircle size={16} /> Connecting…</p>}
    {error && personalOnly && <button className="text-link" type="button" onClick={() => setViewer({ user: null, groups: [], personalToken: false, gitlabUrl: null })}>Use a different GitLab connection</button>}
    {switchMode && <button className="text-link" type="button" onClick={switchMode}>{personalOnly ? 'Connect through Prism server' : 'Connect directly to GitLab'}</button>}
  </div> : <Pending />}</main>;
  if (!viewer.user) return personalOnly
    ? <DirectLogin gitlabUrl={viewer.gitlabUrl} onLogin={reloadViewer} switchMode={switchMode} connectionError={error} />
    : <Login gitlabUrl={viewer.gitlabUrl} onLogin={() => void reloadViewer()} switchMode={switchMode} />;
  const group = viewer.groups.find(value => value.id === groupId) ?? viewer.groups[0];
  const showIssue: ShowIssue = (value, scope) => setIssue({ issue: value, group: scope });
  const openSettings = () => { setMobile(false); setDialog('settings'); };

  return <div className="app-shell">
    <Sidebar current={current} user={viewer.user} go={go} settings={openSettings} mobile={mobile} close={() => setMobile(false)} connected={!error} personalOnly={personalOnly} />
    <div className="workspace-shell">
      <Header current={current} user={viewer.user} go={go} search={() => setDialog('search')} settings={openSettings} menu={() => setMobile(true)} />
      <main className="workspace-content" id="workspace">
        {error && <ErrorNotice error={error} retry={() => void reloadViewer()} />}
        {current.space === 'personal' ? <Personal key={current.view} view={current.view} user={viewer.user} go={go} onIssue={showIssue} onItem={setItem} revision={revision} /> :
          group ? <Management key={`${group.id}:${current.view}`} view={current.view} group={group} groups={viewer.groups} onGroup={setGroupId} go={go} onIssue={showIssue} revision={revision} /> :
            <><Title title="Management Workspace" detail="Plan work across your GitLab groups." /><Card title="Groups" icon={Users}><Empty icon={Users} title="No configured groups are visible" detail="Ask your Prism administrator to configure a GitLab group your account can access." /></Card></>}
      </main>
    </div>
    {dialog === 'search' && <SearchDialog group={current.space === 'management' ? group : undefined} close={() => setDialog(undefined)} onIssue={value => showIssue(value, current.space === 'management' ? group : undefined)} />}
    {dialog === 'settings' && <SettingsDialog viewer={viewer} activeGroup={group} close={() => setDialog(undefined)} onChange={async () => { await reloadViewer(); setRevision(n => n + 1); }} onLogout={() => void logout()} switchMode={switchMode} />}
    {issue && <IssueDialog key={issueKey(issue.issue)} issue={issue.issue} group={issue.group} close={() => setIssue(undefined)} onChange={() => setRevision(value => value + 1)} />}
    {item && <ItemDialog item={item} close={() => setItem(undefined)} />}
  </div>;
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
      const info = await api.desktopInfo();
      setHasServer(Boolean(info.server));
      const preferred = localStorage.getItem('prism-desktop-mode');
      choose(info.server && (preferred === 'server' || !preferred && info.serverSession) ? 'server' : 'direct');
    } catch (value) { setError(errorMessage(value)); }
  };
  useEffect(() => { void load(); }, []);
  if (!mode) return <main className="login-shell">{error ? <div className="login-card"><Brand /><Notice error>{error}</Notice>
    <button className="button" type="button" onClick={() => void load()}>Try again</button>
  </div> : <Pending />}</main>;
  return <WorkspaceApp key={mode} mode={mode} switchMode={hasServer ? () => choose(mode === 'direct' ? 'server' : 'direct') : undefined} />;
}

export function App() {
  return desktop ? <DesktopApp /> : <WorkspaceApp />;
}
