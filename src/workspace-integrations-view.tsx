import { Bell, ExternalLink, GitBranch, LoaderCircle, RefreshCw, RotateCcw, Settings } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { api } from './api.ts';
import { Modal } from './modal.tsx';
import { useInboxActivity } from './desktop-notifications.tsx';
import { Dropdown } from './dropdown.tsx';
import type { Page, Project } from './model.ts';
import { matchesTabQuery } from './model.ts';
import { useCachedResource, useResource } from './resource.ts';
import { useThemeSettings } from './theme.ts';
import { Card, Empty, errorMessage, Notice, Pager, SyncStatus, TabSearch } from './ui.tsx';
import { readGantt } from './workspace-gantt.ts';
import type { GanttChart, GanttProject } from './workspace-gantt.ts';
import type { GanttSource, NotificationEvent, NotificationLevel } from './workspace-integrations.ts';
import { checkboxSettings, defaultGantt, eventEnabled, notificationEvents, notificationLabels, packagePart } from './workspace-integrations.ts';
import { freshness, useNotifications } from './notification-state.tsx';
import { usePreference, useRefreshShortcut } from './workspace-state.ts';

function ProjectLink({ url, children }: { url: string; children: ReactNode }) {
  return url ? <button type="button" className="text-link workspace-link" onClick={() => void api.open(url)}>{children}<ExternalLink size={13} /></button> : <span>{children}</span>;
}

const levelLabels: Record<NotificationLevel, string> = {
  global: 'Account defaults', custom: 'Custom email alerts', disabled: 'Email alerts off',
  watch: 'Most project activity', participating: 'Threads you participate in', mention: 'Mentions only',
};

function NotificationControls({ id, name, writable }: { id: number; name: string; writable: boolean }) {
  const notifications = useNotifications();
  const entry = notifications.entry(id);
  const [confirm, setConfirm] = useState<'customize' | 'remove'>();
  const cancel = useRef<HTMLButtonElement>(null);
  const current = entry.data;
  const stale = !entry.at || entry.at + freshness <= Date.now();
  const active = Boolean(current && !stale && writable && !entry.busy);
  const preview = current?.effective.level === 'custom' ? checkboxSettings(current) : undefined;
  const inherited = current?.own.level === 'global';
  const source = current?.source === 'Global' ? 'account defaults' : current?.source.replace(/^Group · /, 'group ');
  const loadLabel = current ? 'Refresh notification settings' : 'Load notification settings';
  const removing = confirm === 'remove';
  return <div className="notification-control" role="group" aria-label={name + ' email notifications'}>
    {current && <small className="muted" role="status">
      <strong>{levelLabels[current.effective.level]}</strong> · {inherited ? 'Inherited from ' + source : 'Project override'}
      {!writable ? ' · Read-only connection' : stale && ' · Refresh to edit'}
    </small>}
    <div className="workspace-inline">
      <button className="button" type="button" disabled={Boolean(entry.busy)} onClick={() => void notifications.sync(id)}>
        <RefreshCw size={14} className={entry.busy === 'loading' ? 'spin' : ''} />
        {entry.busy === 'loading' ? 'Loading settings…' : entry.busy === 'saving' ? 'Saving changes…' : loadLabel}
      </button>
      {current && writable && !preview && <button className="button" type="button" disabled={!active} onClick={() => setConfirm('customize')}>
        <Settings size={14} /> Customize project emails
      </button>}
      {current && writable && !inherited && <button className="button" type="button" disabled={!active} onClick={() => setConfirm('remove')}>
        <RotateCcw size={14} /> Remove project override
      </button>}
    </div>
    {entry.error && <p className="workspace-error" role="alert">{entry.error}</p>}
    {preview && <fieldset className="notification-events">
      <legend>Send me an email when</legend>
      <div className="workspace-inline">
        {(Object.keys(notificationEvents) as NotificationEvent[]).map(event => {
          const values = notificationEvents[event].map(name => eventEnabled(preview, name));
          const enabled = values.every(Boolean);
          const mixed = !enabled && values.some(Boolean);
          return <label className="checkbox" key={event}><input ref={input => { if (input) input.indeterminate = mixed; }} type="checkbox"
            checked={enabled} aria-checked={mixed ? 'mixed' : enabled}
            disabled={!active} onChange={() => void notifications.edit(id, { event, enabled: !enabled })} /> {notificationLabels[event]}</label>;
        })}
      </div>
    </fieldset>}
    {preview && inherited && writable && <small className="muted">Changing these alerts creates a project override.</small>}
    {confirm && <Modal title={removing ? 'Remove project override?' : 'Customize project emails?'}
      close={() => setConfirm(undefined)} initialFocus={cancel}><div className="modal-body">
      <p>{removing
        ? <>GitLab will use the group or account notification settings for <strong>{name}</strong>.</>
        : <>Enable Custom notifications for <strong>{name}</strong> to choose which project events send email.</>}</p>
      <div className="workspace-inline">
        <button ref={cancel} className="button" type="button" onClick={() => setConfirm(undefined)}>Cancel</button>
        <button className="button primary" type="button" disabled={!active} onClick={() => {
          setConfirm(undefined);
          void notifications.edit(id, removing ? { inherit: true } : {});
        }}>{removing ? 'Remove project override' : 'Enable custom email alerts'}</button>
      </div>
    </div></Modal>}
  </div>;
}

export function NotificationProjects({ writable }: { writable: boolean }) {
  const { direct, followedIssueProjects, followProjectIssues } = useInboxActivity();
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  useEffect(() => { const timer = setTimeout(() => { setQuery(draft.trim()); setPage(1); }, 200); return () => clearTimeout(timer); }, [draft]);
  const data = useCachedResource<Page<Project & { url: string }>>(`project-search:${page}:${query}`, (_, signal) => api.findProjects(query, page, signal));
  useRefreshShortcut(data.reload);
  return <Card title={direct ? 'Project notifications' : 'Project email notifications'} icon={Bell} action={<button type="button" className="button" onClick={data.reload} disabled={data.loading}>
    <RefreshCw size={15} className={data.loading ? 'spin' : ''} /> {data.loading ? 'Loading project list…' : 'Refresh project list'}
  </button>}>
    <div className="workspace-card-footer"><TabSearch label="Search GitLab projects" value={draft} onChange={setDraft} /></div>
    {data.error && <Notice error>{data.error}</Notice>}
    {!data.data && !data.error && <div className="workspace-card-footer loading-inline"><LoaderCircle size={16} /> Loading projects…</div>}
    {data.data && (data.data.items.length ? <div className="workspace-results notification-list">
      {data.data.items.map(project => <div key={project.id}><strong><ProjectLink url={project.url}>{project.name}</ProjectLink></strong>
        <p>{project.path} · #{project.id}</p>
        {direct && <label className="checkbox">
          <input type="checkbox" aria-label={'New issues in Activity Inbox for ' + project.path} checked={Boolean(followedIssueProjects[project.id])}
            onChange={event => followProjectIssues(project, event.target.checked)} /> New issues in Activity Inbox
        </label>}
        <NotificationControls id={project.id} name={project.name} writable={writable} />
      </div>)}
    </div> : <Empty title="No matching projects" />)}
    {data.data && <Pager page={page} data={data.data} onPage={setPage} />}
  </Card>;
}

function GanttSettings({ initial, save, close }: { initial: GanttSource | null; save: (value: GanttSource) => void; close: () => void }) {
  const [source, setSource] = useState(initial ?? { project: 0, ...defaultGantt });
  const [error, setError] = useState('');
  const change = (patch: Partial<GanttSource>) => setSource({ ...source, ...patch });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!Number.isSafeInteger(source.project) || source.project <= 0 || !packagePart.test(source.packageName) || !packagePart.test(source.filename) ||
      source.directory.split('/').includes('..')) { setError('Enter a valid GitLab project ID, package, filename, and archive folder.'); return; }
    save(source);
  };
  return <Modal title="GitLab Gantt package" close={close}><form onSubmit={submit} className="record-content workspace-stack">
    {error && <Notice error>{error}</Notice>}
    <div className="workspace-fields">
      <label>GitLab project ID<input type="number" value={source.project || ''} min={1} required onChange={event => change({ project: event.target.valueAsNumber })} /></label>
      <label>Package<input value={source.packageName} maxLength={128} required onChange={event => change({ packageName: event.target.value.trim() })} /></label>
      <label>Package file<input value={source.filename} maxLength={128} required onChange={event => change({ filename: event.target.value.trim() })} /></label>
      <label>Folder in archive<input value={source.directory} maxLength={256} onChange={event => change({ directory: event.target.value.trim() })} /></label>
    </div>
    <button className="button primary" type="submit">Save package source</button>
  </form></Modal>;
}

function Diagram({ chart }: { chart: GanttChart }) {
  const id = useId().replace(/[^a-z0-9]/gi, '');
  useThemeSettings();
  const theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'neutral';
  const output = useResource(`${id}:${chart.id}:${theme}:${chart.syntax}`, async () => {
    const { default: mermaid } = await import('mermaid');
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme, suppressErrorRendering: true, maxTextSize: 150_000 });
    const { svg } = await mermaid.render(`prism-gantt-${id}`, chart.syntax);
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  });
  if (output.error) return <Notice error>This diagram could not be rendered. Use its project links to continue.</Notice>;
  if (!output.data) return <div className="loading-inline"><LoaderCircle size={16} /> Rendering diagram…</div>;
  return <div className="workspace-gantt-scroll" tabIndex={0} aria-label="Gantt diagram">
    <img src={output.data} alt={`${chart.project}, ${chart.branch} ${chart.kind} Gantt diagram`} />
  </div>;
}

function RelatedProjects({ chart, writable, expanded }: { chart: GanttChart; writable: boolean; expanded: boolean }) {
  const notification = useNotifications();
  const service = useRef(notification);
  service.current = notification;
  const projects = chart.related ?? [];
  const ids = [...new Set(projects.map(project => project.id))];
  const [scan, setScan] = useState(0);
  useEffect(() => {
    if (!expanded) return;
    let active = true;
    void (async () => {
      for (const id of ids) {
        if (!active) break;
        await service.current.sync(id, scan > 0);
      }
    })();
    return () => { active = false; };
  }, [expanded, chart.id, scan, ids.join(',')]);
  return <>
    {ids.length > 0 && <div className="workspace-card-footer"><button className="button" type="button" onClick={() => setScan(value => value + 1)}><RefreshCw size={15} /> Refresh all notification settings</button></div>}
    {projects.length ? <div className="workspace-results notification-list">{projects.map((project: GanttProject, index) => <div key={project.id + ':' + index}>
      <strong><ProjectLink url={project.url}>{project.name}</ProjectLink></strong><p>{project.headline}</p>
      {project.links.length > 0 && <div className="workspace-inline">{project.links.map((link, i) =>
        <ProjectLink key={i} url={link.url}>{[link.label, link.text].filter(Boolean).join(' · ')}</ProjectLink>)}</div>}
      <NotificationControls id={project.id} name={project.name} writable={writable} />
    </div>)}</div> : chart.legacy.length ? <div className="workspace-card-footer workspace-inline">{chart.legacy.map((link, i) =>
      <ProjectLink key={i} url={link.url}>{link.text || link.url}</ProjectLink>)}</div> : <Empty title="No related project details are available" />}
    {chart.notices.map((notice, i) => <Notice key={i}>{notice}</Notice>)}
  </>;
}

export function DependencyGantt({ preference, base, writable, demo }: { preference: string; base: string; writable: boolean; demo: boolean }) {
  const [source, setSource] = usePreference<GanttSource | null>(preference + ':gantt', demo ? { ...defaultGantt, project: 10 } : null);
  const [settings, setSettings] = useState(false);
  const [mode, setMode] = useState<GanttChart['kind']>('dependency');
  const [team, setTeam] = useState('');
  const [query, setQuery] = useState('');
  const [selected, select] = useState('');
  const [expanded, expand] = useState(false);
  const data = useCachedResource(`gantt:${JSON.stringify(source)}`, async () => readGantt((await api.workspaceGantt(source!)).archive, source!, base),
    { enabled: Boolean(source) });
  useRefreshShortcut(data.reload);
  const teams = [...new Set(data.data?.map(chart => chart.team) ?? [])].sort();
  const charts = data.data?.filter(chart => chart.kind === mode && (!team || chart.team === team) &&
    matchesTabQuery(query, chart.team, chart.project, chart.branch, `${chart.project}/${chart.branch}`)) ?? [];
  const chart = charts.find(item => item.id === selected) ?? charts[0];
  return <div className="workspace-stack">
    <Card title="Dependency and consumer timelines" icon={GitBranch} action={<div className="workspace-inline">
      {source && <SyncStatus {...data} />}
      <button className="button" type="button" onClick={() => setSettings(true)}><Settings size={15} /> Package source</button>
      {source && <button className="button" type="button" onClick={data.reload}><RefreshCw size={15} /> Reload</button>}
    </div>}>
      {!source && <Empty title="Choose a GitLab Gantt package" detail="Use the package source to set the project ID and archive name." />}
      {source && !data.data && !data.error && <div className="workspace-card-footer loading-inline"><LoaderCircle size={16} /> Loading Gantt package…</div>}
      {data.error && <Notice error>{data.error}</Notice>}
      {data.data && <>
        <div className="workspace-card-footer workspace-inline">
          <div className="segmented">
            <button type="button" className={mode === 'dependency' ? 'active' : ''} aria-pressed={mode === 'dependency'} onClick={() => setMode('dependency')}>Dependencies</button>
            <button type="button" className={mode === 'consumer' ? 'active' : ''} aria-pressed={mode === 'consumer'} onClick={() => setMode('consumer')}>Consumers</button>
          </div>
          {teams.length > 1 && <Dropdown label="Diagram team" value={team} options={[{ value: '', label: 'All teams' }, ...teams.map(team => ({ value: team, label: team }))]} onChange={setTeam} />}
          <TabSearch label="Search diagrams" value={query} onChange={setQuery} />
          {chart && <Dropdown label="Diagram" value={chart.id} options={charts.map(item => ({ value: item.id, label: `${item.team} · ${item.project}/${item.branch}` }))} onChange={select} />}
          {chart?.generated && <span className="muted" title={chart.generated}>Generated {new Date(chart.generated).toLocaleString()}</span>}
        </div>
        {chart ? <Diagram key={chart.id} chart={chart} /> : <Empty title="No diagrams for this selection" />}
      </>}
    </Card>
    {chart && <Card title="Related projects" icon={Bell} action={<button className="button" type="button" aria-expanded={expanded} onClick={() => expand(value => !value)}>{expanded ? 'Collapse' : 'Expand'}</button>}>
      {expanded && <RelatedProjects key={chart.id} chart={chart} writable={writable} expanded={expanded} />}
    </Card>}
    {settings && <GanttSettings initial={source} close={() => setSettings(false)} save={value => { setSource(value); setSettings(false); setTeam(''); select(''); }} />}
  </div>;
}
