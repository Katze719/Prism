import { Check, CircleDot, Columns3, Download, ListTodo, RefreshCw } from 'lucide-react';
import { useDeferredValue, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { api, desktop, desktopIndexEnabled } from './api.ts';
import { mapLimit } from './concurrency.ts';
import { Modal } from './modal.tsx';
import { Dropdown } from './dropdown.tsx';
import type { Group, Issue, ManagementOverview, Page, Person, Project } from './model.ts';
import { issueKey, pageOf } from './model.ts';
import { useCachedResource, useResource } from './resource.ts';
import { Card, Empty, errorMessage, IssueTable, Notice, Pager, SyncStatus, TabSearch, Tags } from './ui.tsx';
import { usePreference, useRefreshShortcut } from './workspace-state.ts';
import type { IssueChange, IssueChangeResult, WorkspaceData, WorkspaceFilters, WorkspacePlanning } from './workspace-tools.ts';
import { displayDuration, hasLabel, initialWorkspaceFilters, matchesPlanning, matchesWorkspace, milestoneTeam, parseDuration, readWorkspaceSnapshot } from './workspace-tools.ts';

export function downloadFile(name: string, contents: BlobPart, type: string) {
  const blob = new Blob([contents], { type });
  if (desktop) {
    const save = async () => {
      if (blob.size > 25_000_000) throw new Error('Choose a workspace export under 25 MB.');
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('Prism could not read the export.'));
        reader.onload = () => resolve(String(reader.result).split(',', 2)[1]);
        reader.readAsDataURL(blob);
      });
      const { invoke } = await import('@tauri-apps/api/core');
      return invoke<string>('prism_save_workspace_export', { name, payload: data });
    };
    const report = (message: string, error = false) =>
      window.dispatchEvent(new CustomEvent('prism-workspace-export', { detail: { message, error } }));
    void save().then(path => report(`Saved to ${path}`), failure => report(errorMessage(failure), true));
    return;
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function useWorkspace(group: number | undefined, revision: number, { beforeRefresh, indexed, preview = false }: {
  beforeRefresh?: () => void; indexed?: { page: number; plan: WorkspacePlanning }; preview?: boolean;
} = {}) {
  const resource = useCachedResource<WorkspaceData>(`workspace:${group}:${JSON.stringify(indexed)}`, async (publish, signal) => {
    if (indexed && group !== undefined) {
      const data = await api.workbenchPage(group, indexed.page, indexed.plan, publish, signal);
      if (data) return data;
    }
    return api.workspace(group, { publish, signal, preview });
  }, { revision, keepComplete: preview && !indexed });
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState('');
  const [waiting, setWaiting] = useState<string>();
  const sync = resource.data?.sync;
  const dataDate = sync?.updatedAt ?? '';
  const indexing = sync?.state === 'loading' || Boolean(indexed && sync?.state === 'stale');
  useEffect(() => {
    if (resource.loading || resource.error || waiting === undefined && !indexing) return;
    const timer = setTimeout(resource.reload, 3500);
    return () => clearTimeout(timer);
  }, [waiting, indexing, resource.loading, resource.error, resource.reload]);
  useEffect(() => {
    if (waiting === undefined) return;
    const timeout = setTimeout(() => setWaiting(undefined), 90_000);
    return () => clearTimeout(timeout);
  }, [waiting]);
  useEffect(() => { if (waiting !== undefined && dataDate && waiting !== dataDate) setWaiting(undefined); }, [dataDate, waiting]);
  const refresh = async (full = false) => {
    beforeRefresh?.();
    setRefreshError(''); setRefreshing(true);
    try {
      await api.refreshWorkspace(group, full);
      setWaiting(dataDate);
      resource.reload();
    } catch (error) { setRefreshError(errorMessage(error)); }
    finally { setRefreshing(false); }
  };
  useRefreshShortcut(() => { if (!refreshing && waiting === undefined) void refresh(); });
  return { ...resource, refresh, indexing, refreshing: refreshing || waiting !== undefined, error: resource.error ?? (refreshError || undefined) };
}

export function WorkspaceStatus({ workspace }: { workspace: ReturnType<typeof useWorkspace> }) {
  if (workspace.error) return <Notice error action={<button className="text-link" type="button" onClick={() => void workspace.refresh()}>Retry</button>}>{workspace.error}</Notice>;
  const sync = workspace.data?.sync;
  return <SyncStatus loading={workspace.loading || workspace.refreshing || workspace.indexing} stale={sync?.state === 'stale'}
    updatedAt={sync?.updatedAt ?? (sync?.state === 'ready' ? workspace.updatedAt : undefined)} />;
}

export function WorkspaceRefresh({ workspace, full = true }: { workspace: ReturnType<typeof useWorkspace>; full?: boolean }) {
  return <>
    <button type="button" className="button" onClick={() => void workspace.refresh()} disabled={workspace.refreshing}><RefreshCw size={15} /> Refresh</button>
    {full && <button type="button" className="button" onClick={() => void workspace.refresh(true)} disabled={workspace.refreshing}>Full sync</button>}
  </>;
}

export function ScopeChoice({ groups, selected, onChange }: { groups: Group[]; selected?: number; onChange: (id: number | undefined) => void }) {
  return <Dropdown searchable label="Project scope" className="group-dropdown" options={[{ value: '', label: 'Assigned to me' },
    ...groups.map(group => ({ value: group.id, label: group.name }))]} value={selected ?? ''} onChange={value => onChange(value === '' ? undefined : value)} />;
}

export function WorkspaceFilterBar({ data, facets, value, onChange, extra }: {
  data: Pick<WorkspaceData, 'issues' | 'projects'>; facets?: ManagementOverview;
  value: WorkspaceFilters; onChange: (value: WorkspaceFilters) => void; extra?: ReactNode;
}) {
  const set = (patch: Partial<WorkspaceFilters>) => onChange({ ...value, ...patch });
  const [labelSearch, setLabelSearch] = useState('');
  const { people, milestones, teams, labels } = useMemo(() => {
    const people = new Map<number, Person>(), milestones = new Map<number, string>();
    const teams = new Set<string>(), labels = new Set<string>();
    for (const { person } of facets?.workload ?? []) if (person) people.set(person.id, person);
    for (const milestone of facets?.milestones ?? []) {
      milestones.set(milestone.id, milestone.title);
      const team = milestoneTeam(milestone);
      if (team) teams.add(team);
    }
    for (const label of facets?.labels ?? []) labels.add(label);
    for (const issue of data.issues) {
      issue.assignees.forEach(person => people.set(person.id, person));
      issue.labels.forEach(label => labels.add(label));
      if (issue.milestone) milestones.set(issue.milestone.id, issue.milestone.title);
      const team = milestoneTeam(issue.milestone);
      if (team) teams.add(team);
    }
    return {
      people: [...people.values()].sort((a,b) => a.name.localeCompare(b.name)),
      milestones: [...milestones].sort((a,b) => a[1].localeCompare(b[1])),
      teams: [...teams].sort(), labels: [...new Set([...labels, ...value.labels])].sort(),
    };
  }, [data.issues, facets, value.labels]);
  return <div className="workspace-filter-stack">
    <div className="filter-bar workspace-filter-bar">
      <TabSearch label="Search issues" value={value.q} onChange={q => set({ q })} />
      <Dropdown searchable label="Project" value={value.project ?? ''} options={[{ value: '', label: 'All projects' }, ...data.projects.map(project => ({ value: project.id, label: project.path }))]} onChange={project => set({ project: project || undefined })} />
      <Dropdown searchable label="Assignee" value={value.assignee ?? ''} options={[{ value: '', label: 'Everyone' }, { value: 0, label: 'Unassigned' }, ...people.map(person => ({ value: person.id, label: person.name }))]} onChange={assignee => set({ assignee: assignee === '' ? undefined : assignee })} />
      {teams.length > 0 && <Dropdown searchable label="Team" value={value.team ?? ''} options={[{ value: '', label: 'All teams' }, ...teams.map(team => ({ value: team, label: team }))]} onChange={team => set({ team: team || undefined })} />}
      <Dropdown searchable label="Milestone" value={value.milestone ?? ''} options={[{ value: '', label: 'All milestones' }, { value: 0, label: 'No milestone' }, ...milestones.map(([id, label]) => ({ value: id, label }))]} onChange={milestone => set({ milestone: milestone === '' ? undefined : milestone })} />
      <Dropdown searchable label="Issue status" value={value.state ?? ''} options={[{ value: '', label: 'Any status' }, { value: 'opened', label: 'Open' }, { value: 'closed', label: 'Closed' }]} onChange={state => set({ state: state ? state as Issue['state'] : undefined })} />
      {labels.length > 0 && <details className="workspace-label-filter">
        <summary>Labels{value.labels.length > 0 && ` (${value.labels.length})`}</summary>
        <div className="workspace-label-options">
          <div className="workspace-inline">
            <button className="button" type="button" aria-label="Toggle all or any labels" onClick={() => set({ anyLabel: !value.anyLabel })}>{value.anyLabel ? 'OR' : 'AND'}</button>
            {value.labels.length > 0 && <button className="text-link" type="button" onClick={() => set({ labels: [] })}>Clear</button>}
          </div>
          <input type="search" className="workspace-search" value={labelSearch} placeholder="Find labels" aria-label="Find labels"
            onChange={event => setLabelSearch(event.target.value)} />
          {labels.filter(label => value.labels.includes(label) || label.toLowerCase().includes(labelSearch.toLowerCase())).map(label => <label className="checkbox" key={label}><input type="checkbox" checked={value.labels.includes(label)} onChange={event =>
            set({ labels: event.target.checked ? [...value.labels, label] : value.labels.filter(item => item !== label) })} /> {label}</label>)}
        </div>
      </details>}
      {extra}
    </div>
    {value.labels.length > 0 && <div className="workspace-inline">{value.labels.map(label =>
      <button key={label} type="button" className="tag neutral" onClick={() => set({ labels: value.labels.filter(item => item !== label) })} aria-label={`Remove label ${label}`}>{label} ×</button>)}</div>}
  </div>;
}

const emptyBoardData = { issues: [], projects: [] };

export function PersonalBoard({ groups, preference, revision, open }: {
  groups: Group[]; preference: string; revision: number; open: (issue: Issue, group?: Group) => void;
}) {
  const [scope, setScope] = usePreference<number | null>(preference + ':scope', null);
  const group = groups.find(item => item.id === scope);
  const [filters, setFilters] = usePreference(preference + ':filters', initialWorkspaceFilters);
  const [mode, setMode] = usePreference<'board' | 'list'>(preference + ':display', 'board');
  const [page, setPage] = useState(1);
  const matching = useDeferredValue(filters);
  const indexed = Boolean(group && desktopIndexEnabled());
  const plan: WorkspacePlanning = { mode: 'all', filters: matching, recent: [] };
  const workspace = useWorkspace(group?.id, revision, { indexed: indexed ? { page, plan } : undefined, preview: true });
  const facets = useWorkspaceFacets(indexed && workspace.data ? group?.id : undefined, revision);
  const pending = workspace.data?.sync.state === 'loading' || !workspace.data && workspace.loading;
  const selected = useMemo(() => workspace.data?.issues.filter(issue => !issue.epic && matchesWorkspace(issue, matching)) ?? [],
    [workspace.data?.issues, matching]);
  const lanes = [
    { name: 'Open', filter: (issue: Issue) => issue.state === 'opened' && !hasLabel(issue, 'In progress'), icon: CircleDot },
    { name: 'In progress', filter: (issue: Issue) => issue.state === 'opened' && hasLabel(issue, 'In progress'), icon: ListTodo },
    { name: 'Closed', filter: (issue: Issue) => issue.state === 'closed', icon: Check },
  ];
  return <div className="workspace-stack">
    <div className="workspace-inline"><ScopeChoice groups={groups} selected={group?.id} onChange={id => { setScope(id ?? null); setPage(1); }} />
      <div className="segmented" aria-label="Board display">
        <button type="button" className={mode === 'board' ? 'active' : ''} aria-pressed={mode === 'board'} onClick={() => setMode('board')}><Columns3 size={15} /> Board</button>
        <button type="button" className={mode === 'list' ? 'active' : ''} aria-pressed={mode === 'list'} onClick={() => setMode('list')}><ListTodo size={15} /> List</button>
      </div><WorkspaceRefresh workspace={workspace} full={Boolean(group)} />
    </div>
    <WorkspaceStatus workspace={workspace} />
    <WorkspaceFilterBar data={workspace.data ?? emptyBoardData} facets={facets} value={filters} onChange={value => { setFilters(value); setPage(1); }} />
    {indexed && group && mode === 'board' && <div className="work-board">{lanes.map((lane, index) =>
      <IndexedBoardLane key={JSON.stringify([group.id, lane.name, matching])} group={group.id} {...lane} lane={index === 0 ? 'open' : index === 1 ? 'progress' : 'closed'}
        revision={revision} plan={plan} onOpen={issue => open(issue, group)} />)}</div>}
    {!indexed && (selected.length > 0 || pending) && mode === 'board' && <div className="work-board">{lanes.map(lane => {
      const items = selected.filter(lane.filter);
      return <BoardLane key={JSON.stringify([group?.id, lane.name, matching])} {...lane} items={items} pending={pending} onOpen={issue => open(issue, group)} />;
    })}</div>}
    {mode === 'list' && (workspace.data || pending) && <Card title="Work items">
      {pending && !selected.length ? <p className="loading-inline" role="status">Loading issues…</p> :
        <IssueTable issues={(workspace.data?.page ?? pageOf(selected, page)).items} onIssue={issue => open(issue, group)} />}
      {(!pending || indexed) && <Pager page={page} data={workspace.data?.page ?? pageOf(selected, page)} onPage={setPage} />}
    </Card>}
    {!indexed && mode === 'board' && workspace.data?.sync.state === 'ready' && !selected.length && <Card title="Work items"><Empty title="No matching issues" /></Card>}
  </div>;
}

function IndexedBoardLane({ group, name, icon, lane, revision, plan, onOpen }: {
  group: number; name: string; icon: typeof CircleDot; lane: WorkspacePlanning['lane']; revision: number; plan: WorkspacePlanning; onOpen: (issue: Issue) => void;
}) {
  const [page, setPage] = useState(1);
  const workspace = useWorkspace(group, revision, { indexed: { page, plan: { ...plan, lane } } });
  return <BoardLane name={name} icon={icon} items={workspace.data?.issues ?? []} onOpen={onOpen}
    paging={{ page, setPage, data: workspace.data?.page }} pending={!workspace.data || workspace.data.sync.state === 'loading'} />;
}

function BoardLane({ name, icon, items, onOpen, paging, pending }: {
  name: string; icon: typeof CircleDot; items: Issue[]; onOpen: (issue: Issue) => void;
  paging?: { page: number; setPage: (page: number) => void; data?: Page<Issue> }; pending?: boolean;
}) {
  const [localPage, setLocalPage] = useState(1);
  const page = paging?.page ?? Math.min(localPage, Math.max(1, Math.ceil(items.length / 25)));
  const data = paging?.data ?? pageOf(items, page);
  return <Card title={name} icon={icon} action={!pending && data.total !== null && <span className="muted">{data.total}</span>}>
    <div className="work-lane">{!data.items.length && <p className="muted">{pending ? 'Loading issues…' : 'No issues'}</p>}
      {data.items.map(issue =>
      <button className="work-card" key={issueKey(issue)} type="button" onClick={() => onOpen(issue)}>
        <span className="muted">{issue.project} #{issue.iid}</span><strong>{issue.title}</strong>
        {issue.labels.length > 0 && <Tags values={issue.labels.slice(0, 3)} />}
        <span>{issue.assignees.map(person => person.name).join(', ') || 'Unassigned'}</span>
      </button>)}
      {(!pending || paging) && <Pager page={page} data={data} onPage={paging?.setPage ?? setLocalPage} />}
    </div>
  </Card>;
}

function useWorkspaceFacets(group: number | undefined, revision: number) {
  const facets = useResource<ManagementOverview>(`workspace-facets:${group}:${revision}`, publish => api.management(group!, {}, false, publish),
    group !== undefined);
  useEffect(() => {
    if (group === undefined || facets.data?.sync.state === 'ready') return;
    const timer = setInterval(() => { if (!document.hidden) facets.reload(); }, 5000);
    return () => clearInterval(timer);
  }, [group, facets.data?.sync.state]);
  return facets.data;
}

function BulkChanges({ group, records, defaultCompleted, close, changed }: {
  group: number; records: Issue[]; defaultCompleted: boolean; close: () => void; changed: (result: IssueChangeResult[]) => void;
}) {
  const [assignee, setAssignee] = useState('');
  const [milestone, setMilestone] = useState('');
  const [estimate, setEstimate] = useState('');
  const [spent, setSpent] = useState('');
  const [completed, setCompleted] = useState(defaultCompleted);
  const [preview, setPreview] = useState<IssueChange[]>();
  const [results, setResults] = useState<IssueChangeResult[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const projects = [...new Set(records.map(issue => issue.projectId))];
  const options = useResource(`bulk:${group}:${projects.join(',')}`, async () => {
    const lists = await mapLimit(projects, 4, project => api.projectWorkOptions(group, project));
    return {
      people: lists[0].people.filter(person => lists.every(list => list.people.some(item => item.id === person.id))),
      milestones: lists[0].milestones.filter(milestone => lists.every(list => list.milestones.some(item => item.id === milestone.id))),
    };
  });
  const confirm = () => {
    setError('');
    try {
      const changes = {
        ...(assignee !== '' && { assigneeId: Number(assignee) || null }),
        ...(milestone !== '' && { milestoneId: Number(milestone) || null }),
        ...(estimate.trim() && { estimate: parseDuration(estimate) }),
        ...(spent.trim() && { spent: parseDuration(spent) }),
        ...(completed && { completed: true as const }),
      };
      if (!Object.keys(changes).length) throw new Error('Choose at least one change.');
      if ('spent' in changes && records.some(item => item.time === undefined)) {
        throw new Error('Some issues have no cached time totals. Run a full sync before correcting their spent time.');
      }
      setPreview(records.map(issue => ({ projectId: issue.projectId, iid: issue.iid, expectedUpdatedAt: issue.updatedAt,
        expectedSpent: 'spent' in changes ? issue.time?.spent : undefined, ...changes })));
    } catch (failure) { setError(errorMessage(failure)); }
  };
  const apply = async () => {
    if (!preview || busy) return;
    setBusy(true); setError('');
    try { const values = await api.changeWorkspaceIssues(group, preview); setResults(values); changed(values); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  };
  const rowName = (ref: IssueChangeResult['ref']) => records.find(issue => issueKey(issue) === issueKey(ref))?.title;
  return <Modal title="Update selected issues" close={() => { if (!busy) close(); }} width="record-modal">
    <div className="record-content workspace-stack">
      {error && <Notice error>{error}</Notice>}
      {results ? <>
        <div className="workspace-results">{results.map(result => <div key={issueKey(result.ref)}>
          <strong>{rowName(result.ref)}</strong>
          {result.applied.filter(field => field !== 'subscription').length > 0 && <p>Saved {result.applied.filter(field => field !== 'subscription').join(', ')}.</p>}
          {result.errors.map((item, index) => <p className="workspace-error" key={index}>{item.field && `${item.field} · `}{item.message}</p>)}
        </div>)}</div>
        <div className="workspace-inline"><button className="button primary" type="button" onClick={close}>Done</button></div>
      </> : preview ? <>
        <div className="workspace-results">{preview.map(patch => {
          const issue = records.find(record => issueKey(record) === issueKey(patch))!;
          return <div key={issueKey(patch)}><strong>{issue.title}</strong><p>{[
            patch.assigneeId !== undefined && `Assignee: ${options.data?.people.find(person => person.id === patch.assigneeId)?.name ?? 'Unassigned'}`,
            patch.milestoneId !== undefined && `Milestone: ${options.data?.milestones.find(item => item.id === patch.milestoneId)?.title ?? 'None'}`,
            patch.estimate !== undefined && `Estimate: ${displayDuration(issue.time?.estimate)} → ${displayDuration(patch.estimate)}`,
            patch.spent !== undefined && `Spent total: ${displayDuration(issue.time?.spent)} → ${displayDuration(patch.spent)}`,
            patch.completed && 'Add Completed label',
          ].filter(Boolean).join(' · ')}</p></div>;
        })}</div>
        <div className="workspace-inline"><button className="button" type="button" disabled={busy} onClick={() => setPreview(undefined)}>Back</button>
          <button className="button primary" type="button" disabled={busy} onClick={() => void apply()}>{busy ? 'Saving…' : `Save ${records.length} issues`}</button></div>
      </> : <>
        <div className="workspace-fields">
          <label>Assignee<select value={assignee} onChange={event => setAssignee(event.target.value)}>
            <option value="">Keep current</option><option value="0">Unassign</option>
            {options.data?.people.map(person => <option value={person.id} key={person.id}>{person.name}</option>)}
          </select></label>
          <label>Milestone<select value={milestone} onChange={event => setMilestone(event.target.value)}>
            <option value="">Keep current</option><option value="0">Clear milestone</option>
            {options.data?.milestones.map(item => <option value={item.id} key={item.id}>{item.title}</option>)}
          </select></label>
          <label>Time estimate<input value={estimate} placeholder="e.g. 2h 30m" onChange={event => setEstimate(event.target.value)} /></label>
          <label>Total time spent<input value={spent} placeholder="e.g. 1h 30m" onChange={event => setSpent(event.target.value)} /></label>
        </div>
        {options.error && <Notice>{options.error}</Notice>}
        <label className="checkbox"><input type="checkbox" checked={completed} onChange={event => setCompleted(event.target.checked)} /> Mark closed issues as Completed</label>
        <div className="workspace-inline"><button className="button primary" type="button" onClick={confirm}>Review {records.length} issues</button></div>
      </>}
    </div>
  </Modal>;
}

const planningModes = [
  { value: 'all', label: 'All work items' }, { value: 'assign', label: 'Needs assignee' },
  { value: 'milestone', label: 'Needs milestone' }, { value: 'time', label: 'Needs estimate' },
  { value: 'complete', label: 'Completion follow-up' }, { value: 'feedback', label: 'Feedback' },
] as const;
type PlanningMode = typeof planningModes[number]['value'];

export function WorkPlanning({ group, revision, preference, base, writable, open, afterChange }: {
  group: number; revision: number; preference: string; base: string; writable: boolean; open: (issue: Issue) => void; afterChange: () => void;
}) {
  const [filters, setFilters] = usePreference(preference + ':filters', initialWorkspaceFilters);
  const [mode, setMode] = usePreference<PlanningMode>(preference + ':mode', 'all');
  const [days, setDays] = usePreference(preference + ':complete-days', 14);
  const [showCompleted, setShowCompleted] = usePreference(preference + ':show-completed', false);
  const [selection, select] = useState<Map<string, Issue>>(new Map());
  const [batch, setBatch] = useState<Issue[]>();
  const [recent, setRecent] = useState<Set<string>>(new Set());
  const [patched, setPatched] = useState<Map<string, Issue>>(new Map());
  const [page, setPage] = useState(1);
  const indexed = desktopIndexEnabled();
  const query = useDeferredValue(filters);
  const indexedPlan: WorkspacePlanning = { mode, filters: query, recent: [...recent],
    completedSince: showCompleted ? new Date(Date.now() - days * 86_400_000).toISOString() : undefined };
  const workspace = useWorkspace(group, revision, {
    beforeRefresh: () => { setRecent(new Set()); select(new Map()); }, indexed: indexed ? { page, plan: indexedPlan } : undefined,
  });
  const facets = useWorkspaceFacets(indexed ? group : undefined, revision);
  const [snapshot, setSnapshot] = useState<{ updatedAt: string; issues: Issue[] }>();
  const [snapshotPage, setSnapshotPage] = useState(1);
  const [snapshotError, setSnapshotError] = useState('');
  const [snapshotBusy, setSnapshotBusy] = useState(false);

  const available = useMemo(() => workspace.data?.issues.map(issue => {
    const updated = patched.get(issueKey(issue));
    return updated && updated.updatedAt >= issue.updatedAt ? updated : issue;
  }) ?? [], [workspace.data?.issues, patched]);
  const filtered = useMemo(() => workspace.data?.page ? available : available.filter(issue => matchesPlanning(issue, {
    ...indexedPlan, filters,
  })), [available, workspace.data?.page, filters, mode, recent, showCompleted, days]);
  const tablePage = workspace.data?.page ? { ...workspace.data.page, items: available } : pageOf(filtered, page);
  const reset = () => { select(new Map()); setPage(1); };
  const check = (items: Issue[], checked: boolean) => {
    const next = new Map(selection);
    for (const issue of items) {
      if (!checked) next.delete(issueKey(issue));
      else if (next.size < 50) next.set(issueKey(issue), issue);
    }
    select(next);
  };
  const apply = (results: IssueChangeResult[]) => {
    setPatched(previous => {
      const next = new Map(previous);
      for (const result of results) if (result.issue) next.set(issueKey(result.ref), result.issue);
      return next;
    });
    setRecent(previous => new Set([...previous, ...results.filter(result => result.applied.includes('completed')).map(result => issueKey(result.ref))]));
    select(new Map());
    workspace.reload();
    afterChange();
  };
  const selectable = tablePage.items.filter(issue => !recent.has(issueKey(issue)));
  const withSnapshotData = async (run: (data: WorkspaceData) => void | Promise<void>) => {
    if (!workspace.data || snapshotBusy) return;
    setSnapshotBusy(true);
    setSnapshotError('');
    try { await run(indexed ? await api.workspace(group) : workspace.data); }
    catch (error) { setSnapshotError(errorMessage(error)); }
    finally { setSnapshotBusy(false); }
  };
  return <div className="workspace-stack">
    <div className="workspace-inline"><Dropdown label="Planning view" value={mode} options={planningModes} onChange={value => { setMode(value); reset(); }} />
      <WorkspaceRefresh workspace={workspace} />
      <button className="button" type="button" disabled={snapshotBusy || workspace.loading || workspace.data?.sync.state !== 'ready'} onClick={() => void withSnapshotData(data => {
        const issues = data.issues.filter(issue => !issue.confidential).map(issue => ({
          projectId: issue.projectId, iid: issue.iid, title: issue.title, state: issue.state, labels: issue.labels, dueDate: issue.dueDate,
        }));
        downloadFile('prism-snapshot.json', JSON.stringify({ version: 1, gitlab: base, group, updatedAt: data.sync.updatedAt, issues }), 'application/json');
      })}><Download size={15} /> Save snapshot</button>
      <label className="button workspace-file-button">Open snapshot<input type="file" accept=".json,application/json"
        disabled={snapshotBusy || workspace.loading || workspace.data?.sync.state !== 'ready'} onChange={event => {
          const file = event.target.files?.[0]; event.target.value = ''; setSnapshotError('');
          if (!file || !workspace.data) return;
          if (file.size > 25_000_000) { setSnapshotError('Choose a Prism snapshot smaller than 25 MB.'); return; }
          void withSnapshotData(async data => {
            setSnapshot(readWorkspaceSnapshot(JSON.parse(await file.text()), base, group, data.issues)); setSnapshotPage(1);
          });
        }} /></label>
    </div>
    <WorkspaceStatus workspace={workspace} />
    {snapshotError && <Notice error>{snapshotError}</Notice>}
    {workspace.data && <>
      <WorkspaceFilterBar data={workspace.data} facets={facets} value={filters} onChange={value => { setFilters(value); reset(); }} />
      {mode === 'complete' && <div className="workspace-inline">
        <label className="checkbox"><input type="checkbox" checked={showCompleted} onChange={event => { setShowCompleted(event.target.checked); reset(); }} /> Show completed issues</label>
        {showCompleted && <label className="workspace-inline">Last <input aria-label="Days of completion history" type="number" min="1" max="365" value={days}
          onChange={event => { setDays(Math.min(365, Math.max(1, event.target.valueAsNumber || 14))); reset(); }} /> days</label>}
      </div>}
      <Card title={planningModes.find(item => item.value === mode)!.label} icon={ListTodo} action={writable && selection.size > 0 &&
        <button className="button primary" type="button" onClick={() => setBatch([...selection.values()])}>Edit {selection.size} selected</button>}>
        {tablePage.items.length > 0 ? <div className="table-scroll"><table className="issue-table">
          <thead><tr>{writable && <th scope="col"><label className="checkbox-target"><input type="checkbox" aria-label="Select this page" disabled={!selectable.length}
            checked={Boolean(selectable.length) && selectable.every(issue => selection.has(issueKey(issue)))} onChange={event => check(selectable, event.target.checked)} /></label></th>}
            <th scope="col">Issue</th><th scope="col">Assignee</th><th scope="col">Milestone</th><th scope="col">Estimate / Spent</th></tr></thead>
          <tbody>{tablePage.items.map(issue => <tr key={issueKey(issue)} className={recent.has(issueKey(issue)) ? 'workspace-completed' : undefined}>
            {writable && <td><label className="checkbox-target"><input type="checkbox" aria-label={`Select ${issue.title}`} disabled={recent.has(issueKey(issue)) || selection.size >= 50 && !selection.has(issueKey(issue))}
              checked={selection.has(issueKey(issue))} onChange={event => check([issue], event.target.checked)} /></label></td>}
            <td><button className="row-title" type="button" onClick={() => open(issue)}>{issue.title}</button><small className="workspace-caption">{issue.project} · #{issue.iid}</small>
              {issue.labels.length > 0 && <Tags values={issue.labels.slice(0, 3)} />}</td>
            <td>{issue.assignees.map(person => person.name).join(', ') || 'Unassigned'}</td>
            <td>{issue.milestone?.title ?? '—'}</td>
            <td>{displayDuration(issue.time?.estimate)} / {displayDuration(issue.time?.spent)}</td>
          </tr>)}</tbody>
        </table></div> : !tablePage.partial && <Empty title="No matching issues" />}
        <Pager page={page} data={tablePage} onPage={setPage} />
      </Card>
    </>}
    {batch && <BulkChanges group={group} records={batch} defaultCompleted={mode === 'complete'} close={() => setBatch(undefined)} changed={apply} />}
    {snapshot && <Modal title="Workspace snapshot" width="record-modal" close={() => setSnapshot(undefined)}><div className="record-content workspace-stack">
      <Notice>Read-only snapshot from {new Date(snapshot.updatedAt).toLocaleString()}</Notice>
      <IssueTable issues={pageOf(snapshot.issues, snapshotPage).items} onIssue={issue => { setSnapshot(undefined); open(issue); }} />
      <Pager page={snapshotPage} data={pageOf(snapshot.issues, snapshotPage)} onPage={setSnapshotPage} />
    </div></Modal>}
  </div>;
}

export function projectTitle(project: Project, projects: Project[]) {
  const matches = projects.filter(item => item.name === project.name);
  if (matches.length < 2) return project.name;
  const suffix = (path: string, length: number) => path.split('/').slice(0, -1).slice(-length).join('/');
  for (let length = 1; length < project.path.split('/').length; length++) {
    const context = suffix(project.path, length);
    if (matches.every(item => item.id === project.id || suffix(item.path, length) !== context)) return `${project.name} · ${context}`;
  }
  return project.path;
}
