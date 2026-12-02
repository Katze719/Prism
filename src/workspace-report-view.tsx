import { Activity, BarChart3, CalendarDays, Download, Users } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from './api.ts';
import { Modal } from './modal.tsx';
import { Dropdown } from './dropdown.tsx';
import { RichText } from './markdown-editor.tsx';
import type { Issue } from './model.ts';
import { issueKey, pageOf } from './model.ts';
import { Card, dateLabel, Empty, errorMessage, IssueTable, Notice, Pager, TextLink } from './ui.tsx';
import type { WorkspaceFilters } from './workspace-tools.ts';
import { displayDuration, filterSelection, hasLabel, initialWorkspaceFilters, matchesWorkspace, milestoneTeam, workspaceCSV } from './workspace-tools.ts';
import type { CapacityEntry, TeamGroups } from './workspace-reports.ts';
import { capacityForecast, localDay, readCapacity, reportTrends, teamProgress, totalProgress } from './workspace-reports.ts';
import { downloadFile, projectTitle, useWorkspace, WorkspaceFilterBar, WorkspaceRefresh, WorkspaceStatus } from './workspace-views.tsx';
import { usePreference } from './workspace-state.ts';

const reports = [
  { value: 'milestones', label: 'Milestone progress' }, { value: 'team', label: 'Team → assignee' },
  { value: 'assignee', label: 'Assignee → team' }, { value: 'factor', label: 'Estimate factor' },
  { value: 'projects', label: 'Project activity' }, { value: 'owners', label: 'Assignee counts' },
  { value: 'authors', label: 'Author counts' }, { value: 'trends', label: 'Work item trends' },
  { value: 'pareto', label: 'Estimate Pareto' }, { value: 'closed', label: 'Closed by date' },
] as const;
type Mode = typeof reports[number]['value'];
type StatusReport = { title: string; summary: string; ai?: string };
const asPercent = (value: number | null) => value === null ? '—' : `${Math.round(value * 100)}%`;

function TrendChart({ rows, hours }: { rows: ReturnType<typeof reportTrends>; hours: boolean }) {
  const series = hours ? ['Estimated hours', 'Spent hours'] : ['Reported', 'Closed', 'Still open'];
  const columns = rows.map(row => hours ? [row.estimated / 3600, row.spent / 3600] : [row.reported, row.completed, row.backlog]);
  const peak = Math.max(1, ...columns.flat());
  return <>
    <div className="chart-legend workspace-chart-legend">{series.map(label => <span key={label}><i />{label}</span>)}</div>
    <div className="workspace-chart-scroll" tabIndex={0} aria-label="Weekly trend chart">
      <div className="chart-grid" style={{ gridTemplateColumns: `repeat(${rows.length}, minmax(48px, 1fr))` }} aria-hidden="true">
        {rows.map((row, index) => <div className="chart-column" key={row.week}
          title={columns[index].map((count, seriesIndex) => `${series[seriesIndex]} ${+count.toFixed(2)}`).join(' · ')}>
          <div className="chart-pair">{columns[index].map((value, slot) => <span key={slot} style={{ height: `${100 * value / peak}%` }} />)}</div>
          <span>{dateLabel(row.week)}</span>
        </div>)}
      </div>
    </div>
  </>;
}

function ReportTable({ title, headers, rows, action }: { title: string; headers: string[]; rows: { id: string; cells: ReactNode[] }[]; action?: ReactNode }) {
  const [page, setPage] = useState(1);
  const current = Math.min(page, Math.max(1, Math.ceil(rows.length / 25)));
  const model = pageOf(rows, current);
  return <Card title={title} icon={BarChart3} action={action}>
    {rows.length ? <div className="table-scroll"><table className="issue-table">
      <thead><tr>{headers.map(header => <th key={header} scope="col">{header}</th>)}</tr></thead>
      <tbody>{model.items.map(row => <tr key={row.id}>{row.cells.map((cell, i) => <td key={i}>{cell}</td>)}</tr>)}</tbody>
    </table></div> : <Empty title="No matching work items" />}
    <Pager page={current} data={model} onPage={setPage} />
  </Card>;
}

async function exportReport(status: StatusReport) {
  const { jsPDF } = await import('jspdf');
  const pdf = new jsPDF();
  pdf.setProperties({ title: status.title, creator: 'Prism' });
  pdf.setFontSize(18);
  const heading: string[] = pdf.splitTextToSize(status.title, 174);
  pdf.text(heading, 18, 22, { lineHeightFactor: 1.3 });
  pdf.setFontSize(11);
  const lines: string[] = pdf.splitTextToSize(status.summary + (status.ai ? '\n\nAI summary\n' + status.ai : ''), 174);
  let y = 28 + heading.length * 7;
  for (const line of lines) {
    if (y >= 277) { pdf.addPage(); y = 22; }
    pdf.text(line, 18, y);
    y += 5.5;
  }
  downloadFile('milestone-status-report.pdf', pdf.output('arraybuffer'), 'application/pdf');
}

function Counts({ mode, issues, projectNames, drill }: {
  mode: 'projects' | 'owners' | 'authors'; issues: Issue[]; projectNames: Map<number, string>; drill: (label: string, issues: Issue[]) => void;
}) {
  const grouped = new Map<string, { name: string; issues: Issue[]; timed: Issue[] }>();
  for (const issue of issues) {
    const people = mode === 'authors' ? [issue.author] : issue.assignees.length ? issue.assignees : [null];
    const identities: [string, string][] = mode === 'projects' ? [[String(issue.projectId), projectNames.get(issue.projectId) ?? issue.project]] :
      people.map(person => [String(person?.id ?? 0), person ? `${person.name} (@${person.username})` : mode === 'owners' ? 'Unassigned' : 'Unknown author']);
    for (const [id, name] of identities) {
      const row = grouped.get(id) ?? { name, issues: [], timed: [] };
      row.issues.push(issue);
      if (issue.milestone?.state === 'active') row.timed.push(issue);
      grouped.set(id, row);
    }
  }
  return <ReportTable title={reports.find(report => report.value === mode)!.label}
    headers={[mode === 'projects' ? 'Project' : 'Person', 'Open', 'Closed', 'Total', ...(mode === 'projects' ? ['Active milestone estimate', 'Active milestone spent'] : [])]}
    rows={[...grouped].sort(([, a], [, b]) => b.issues.length - a.issues.length || a.name.localeCompare(b.name)).map(([id, row]) => {
      const count = totalProgress(row.issues);
      const time = totalProgress(row.timed);
      return { id, cells: [<TextLink onClick={() => drill(row.name, row.issues)}>{row.name}</TextLink>, count.open, count.closed, row.issues.length,
        ...(mode === 'projects' ? [displayDuration(time.estimate), displayDuration(time.spent)] : [])] };
    })} />;
}

export function WorkspaceReports({ group, revision, preference, initial, ai, base, open }: {
  group: number; revision: number; preference: string; initial: Mode; ai: boolean; base: string; open: (issue: Issue) => void;
}) {
  const [mode, setMode] = usePreference<Mode>(preference + ':report', initial);
  const [filters, setFilters] = usePreference<WorkspaceFilters>(preference + ':filters', initialWorkspaceFilters);
  const sharedPrefs = preference.replace(/:[^:]+$/, '');
  const [capacity, setCapacity] = usePreference<CapacityEntry[]>(sharedPrefs + ':capacity', []);
  const [teamGroups, setTeamGroups] = usePreference<TeamGroups>(sharedPrefs + ':team-groups', {});
  const [teamGroup, setTeamGroup] = useState('');
  const [forecastEdits, setForecastEdits] = useState<Record<string, number>>({});
  const [manage, setManage] = useState(false);
  const [groupName, setGroupName] = useState('');
  const [editingGroup, setEditingGroup] = useState('');
  const [groupTeams, setGroupTeams] = useState<string[]>([]);
  const [preview, setPreview] = useState<CapacityEntry[]>();
  const [error, setError] = useState('');
  const [timeMode, setTimeMode] = useState(false);
  const [windowSize, setWindowSize] = useState(16);
  const [scheduled, setScheduled] = useState(false);
  const [showClosed, setShowClosed] = useState(true);
  const [detail, setDetail] = useState<{ title: string; issues: Issue[] }>();
  const [detailPage, setDetailPage] = useState(1);
  const [report, setReport] = useState<StatusReport>();
  const [reportBusy, setReportBusy] = useState(false);
  const [closedPage, setClosedPage] = useState(1);
  const [from, setFrom] = usePreference(preference + ':from', localDay(new Date(Date.now() - 30 * 86_400_000)));
  const [to, setTo] = usePreference(preference + ':to', localDay(new Date()));
  const workspace = useWorkspace(group, revision);
  const data = workspace.data;
  const today = localDay(new Date());
  const all = useMemo(() => data?.issues.filter(issue => matchesWorkspace(issue, filters) && !hasLabel(issue, 'Duplicate') &&
    (!teamGroup || (teamGroups[teamGroup] ?? []).includes(milestoneTeam(issue.milestone))) &&
    (!scheduled || issue.milestone?.dueDate) && (showClosed || mode === 'closed' || issue.state === 'opened')) ?? [],
    [data, filters, teamGroup, teamGroups, scheduled, showClosed, mode]);
  const teams = [...new Set([...(data?.issues ?? []).map(issue => milestoneTeam(issue.milestone)), ...capacity.map(row => row.team)].filter(Boolean))].sort();
  const names = new Map(data?.projects.map(project => [project.id, projectTitle(project, data.projects)]) ?? []);
  const knownUsernames = [...new Set(data?.issues.flatMap(issue => issue.assignees.map(person => person.username)) ?? [])];
  const drill = (title: string, issues: Issue[]) => { setDetail({ title, issues }); setDetailPage(1); };
  const finish = (issues: Issue[], team: string) => {
    const results = teamProgress(issues).flatMap(row => row.person && row.team === team ?
      [capacityForecast(row.issues, row.person.username, team, capacity, today, forecastEdits[`${team}:${row.person.id}`]).finish] : []);
    return results.length && results.every(Boolean) ? results.filter((date): date is string => Boolean(date)).sort().at(-1) ?? '—' : '—';
  };
  const milestoneRows = new Map<number, { title: string; team: string; due: string; issues: Issue[] }>();
  if (mode === 'milestones') for (const issue of all) {
    if (!issue.milestone) continue;
    const milestone = issue.milestone;
    const row = milestoneRows.get(milestone.id) ?? { title: milestone.title, team: milestoneTeam(milestone), due: milestone.dueDate ?? '', issues: [] };
    row.issues.push(issue);
    milestoneRows.set(milestone.id, row);
  }
  const status = (row: { title: string; team: string; due: string; issues: Issue[] }) => {
    const totals = totalProgress(row.issues);
    const forecast = finish(row.issues, row.team);
    const summary = [
      `Due: ${row.due || 'Unscheduled'}`,
      `Forecast: ${forecast}`,
      `Issues: ${totals.open} open, ${totals.closed} closed, ${totals.unestimated} open without an estimate`,
      `Progress: ${totals.completion === null ? 'No estimate' : totals.completion + '%'}`,
      `Estimated: ${displayDuration(totals.estimate)} | Spent: ${displayDuration(totals.spent)} | Remaining: ${displayDuration(totals.remaining)}`,
      '',
      ...teamProgress(row.issues).filter(person => person.team === row.team).map(person =>
        `${person.person?.name ?? 'Unassigned'}: ${person.open} open, ${person.closed} closed, ${displayDuration(person.remaining)} remaining`),
    ].join('\n');
    setReport({ title: row.title, summary });
  };
  const closed = mode === 'closed' ? all.filter(issue => issue.state === 'closed' && issue.closedAt &&
    localDay(new Date(issue.closedAt)) >= from && localDay(new Date(issue.closedAt)) <= to).sort((a,b) => b.closedAt!.localeCompare(a.closedAt!)) : [];
  const closedData = pageOf(closed, closedPage);
  const trend = mode === 'trends' ? reportTrends(all, today).slice(-windowSize) : [];
  const pareto = mode === 'pareto' ? all.filter(issue => issue.time && issue.time.estimate > 0).sort((a,b) => b.time!.estimate - a.time!.estimate) : [];
  const sum = pareto.reduce((total, issue) => total + issue.time!.estimate, 0);
  let running = 0;
  const grouped = mode === 'team' || mode === 'assignee' || mode === 'factor' ? teamProgress(all)
    .filter(row => mode !== 'factor' || row.factor !== null)
    .sort((a,b) => mode === 'assignee' ? (a.person?.name ?? '').localeCompare(b.person?.name ?? '') || a.team.localeCompare(b.team) :
      a.team.localeCompare(b.team) || (a.person?.name ?? '').localeCompare(b.person?.name ?? '')) : [];
  const allocations = new Map<string, { name: string; total: number }>();
  if (mode === 'team' && !filterSelection(filters.teams, filters.team).length && !teamGroup &&
    !filterSelection(filters.milestones, filters.milestone).length) {
    for (const row of grouped) {
      if (!row.person || allocations.has(row.person.username)) continue;
      const values = capacity.filter(item => item.username === row.person!.username.toLowerCase() && item.allocation !== null);
      if (values.length) allocations.set(row.person.username, { name: row.person.name, total: values.reduce((sum, item) => sum + item.allocation!, 0) });
    }
  }
  return <div className="workspace-stack">
    <div className="workspace-inline">
      <Dropdown label="Report" value={mode} options={reports} onChange={setMode} />
      <WorkspaceRefresh workspace={workspace} />
      <button className="button" type="button" onClick={() => setManage(true)}><Users size={15} /> Capacity and teams</button>
    </div>
    <WorkspaceStatus workspace={workspace} />
    {error && <Notice error>{error}</Notice>}
    {data && <WorkspaceFilterBar data={data} value={filters} onChange={next => { setFilters(next); setClosedPage(1); }} />}
    <div className="workspace-inline">
      {Object.keys(teamGroups).length > 0 && <Dropdown label="Team group" value={teamGroup} options={[{ value: '', label: 'All team groups' },
        ...Object.keys(teamGroups).sort().map(name => ({ value: name, label: name }))]} onChange={setTeamGroup} />}
      <label className="checkbox"><input type="checkbox" checked={scheduled} onChange={event => { setScheduled(event.target.checked); setClosedPage(1); }} /> Scheduled milestones only</label>
      {mode !== 'closed' && <label className="checkbox"><input type="checkbox" checked={showClosed} onChange={event => setShowClosed(event.target.checked)} /> Show closed</label>}
    </div>
    {mode === 'milestones' && <ReportTable title="Milestone progress" headers={['Milestone', 'Due', 'Open', 'Closed', 'Progress', 'Remaining', 'Forecast', 'Report']}
      rows={[...milestoneRows].sort(([, a], [, b]) => (a.due || '9999').localeCompare(b.due || '9999')).map(([id, row]) => {
        const progress = totalProgress(row.issues);
        return { id: String(id), cells: [<TextLink onClick={() => drill(row.title, row.issues)}>{row.title}</TextLink>, row.due || '—', progress.open,
          progress.closed, progress.completion === null ? '—' : progress.completion + '%', displayDuration(progress.remaining), finish(row.issues, row.team),
          <TextLink onClick={() => status(row)}>View report</TextLink>] };
      })} />}
    {(mode === 'team' || mode === 'assignee' || mode === 'factor') && <ReportTable title={reports.find(item => item.value === mode)!.label}
      headers={[mode === 'assignee' ? 'Assignee' : 'Team', mode === 'assignee' ? 'Team' : 'Assignee', 'Open', 'Closed', 'Estimate', 'Spent', 'Estimate factor',
        ...(mode === 'factor' ? [] : ['Progress', 'Remaining', 'Allocation', 'Forecast'])]}
      rows={grouped.map(row => {
        const person = row.person?.name ?? 'Unassigned';
        const team = row.team || 'No team';
        const id = `${row.team}:${row.person?.id ?? 0}`;
        const forecast = row.person ? capacityForecast(row.issues, row.person.username, row.team, capacity, today, forecastEdits[id]) : undefined;
        const allocation = forecast?.allocation;
        const drillTeam = <TextLink onClick={() => drill(team, all.filter(issue => milestoneTeam(issue.milestone) === row.team))}>{team}</TextLink>;
        const drillPerson = <TextLink onClick={() => drill(`${person} · ${team}`, row.issues)}>{person}</TextLink>;
        return { id, cells: [mode === 'assignee' ? drillPerson : drillTeam, mode === 'assignee' ? drillTeam : drillPerson, row.open, row.closed,
          displayDuration(row.estimate), displayDuration(row.spent), asPercent(row.factor), ...(mode === 'factor' ? [] : [
            row.completion === null ? '—' : row.completion + '%', displayDuration(row.remaining),
            allocation === null || allocation === undefined ? '—' : <label className="workspace-inline"><input type="number" min={0} max={1000} step={1}
              className="workspace-allocation" aria-label={`Allocation for ${person}, ${team}`} value={+(allocation * 100).toFixed(2)} onChange={event => {
                const value = event.target.valueAsNumber;
                if (value >= 0 && value <= 1000) setForecastEdits(previous => ({ ...previous, [id]: value / 100 }));
              }} /> %</label>, forecast?.finish ?? '—',
          ])] };
      })} />}
    {(mode === 'projects' || mode === 'owners' || mode === 'authors') && <Counts mode={mode} issues={all} projectNames={names} drill={drill} />}
    {allocations.size > 0 && <ReportTable title="Allocation across all teams" headers={['Assignee', 'Team allocation']}
      rows={[...allocations].sort(([, a], [, b]) => a.name.localeCompare(b.name)).map(([id, row]) => ({ id, cells: [row.name, asPercent(row.total)] }))} />}
    {mode === 'trends' && <>
      <Card title={timeMode ? 'Estimated and spent hours by week' : 'Cumulative work items by week'} icon={Activity} action={<div className="workspace-inline">
        <Dropdown label="Trend period" value={windowSize} options={[{ value: 8, label: '8 weeks' }, { value: 16, label: '16 weeks' }, { value: 52, label: '1 year' }, { value: 104, label: '2 years' }]} onChange={setWindowSize} />
        <label className="checkbox"><input type="checkbox" checked={timeMode} onChange={event => setTimeMode(event.target.checked)} /> Hours</label>
      </div>}>
        <TrendChart rows={trend} hours={timeMode} />
      </Card>
      <ReportTable title="Weekly values" headers={['Week of', 'New', 'Closed in week', 'Still open', 'Estimated', 'Spent']} rows={[...trend].reverse().map(row => ({
        id: row.week, cells: [row.week, row.opened, row.closed, row.backlog, displayDuration(row.estimated), displayDuration(row.spent)],
      }))} />
    </>}
    {mode === 'pareto' && <ReportTable title="Work items by estimate" headers={['Issue', 'Estimate', 'Cumulative estimate']}
      rows={pareto.map(issue => {
        running += issue.time!.estimate;
        const value = Math.round(running * 100 / sum);
        return { id: issueKey(issue), cells: [<TextLink onClick={() => open(issue)}>{issue.title}</TextLink>, displayDuration(issue.time!.estimate),
          <span className="workspace-meter"><progress max={100} value={value} aria-label="Cumulative estimate" /> {value}%</span>] };
      })} />}
    {mode === 'closed' && <Card title="Closed work items" icon={CalendarDays}>
      <div className="workspace-card-footer workspace-inline">
        <label>From <input type="date" value={from} onChange={event => { setFrom(event.target.value); setClosedPage(1); }} /></label>
        <label>To <input type="date" min={from} value={to} onChange={event => { setTo(event.target.value); setClosedPage(1); }} /></label>
        <button className="button" type="button" disabled={!closed.length} onClick={() => downloadFile(`closed-issues_${from}_${to}.csv`, workspaceCSV([
          ['Project', 'Issue', 'Title', 'Labels', 'Closed', 'Assignees', 'Milestone', 'Estimated hours', 'Spent hours'],
          ...closed.map(issue => [issue.project, String(issue.iid), issue.title, issue.labels.join(', '), issue.closedAt!,
            issue.assignees.map(person => person.name).join(', '), issue.milestone?.title ?? '', issue.time ? String(issue.time.estimate / 3600) : '',
            issue.time ? String(issue.time.spent / 3600) : '']),
        ]), 'text/csv;charset=utf-8')}><Download size={15} /> Export CSV</button>
      </div>
      {[from, to].every(Boolean) && from > to && <Notice error>Choose an end date on or after the start date.</Notice>}
      <IssueTable issues={closedData.items} onIssue={open} /><Pager page={closedPage} data={closedData} onPage={setClosedPage} />
    </Card>}
    {detail && <Modal title={detail.title} close={() => setDetail(undefined)} width="record-modal"><div className="record-content">
      <IssueTable issues={pageOf(detail.issues, detailPage).items} onIssue={issue => { setDetail(undefined); open(issue); }} />
      <Pager page={detailPage} data={pageOf(detail.issues, detailPage)} onPage={setDetailPage} />
    </div></Modal>}
    {report && <Modal title={report.title} close={() => setReport(undefined)} width="record-modal"><div className="record-content workspace-stack">
      {error && <Notice error>{error}</Notice>}
      <p className="workspace-result-text">{report.summary}</p>
      {report.ai && <RichText text={report.ai} base={base} />}
      <div className="workspace-inline"><button className="button" type="button" onClick={() => void exportReport(report).catch(failure => setError(errorMessage(failure)))}><Download size={15} /> Export PDF</button>
        {ai && <button className="button" type="button" disabled={reportBusy} onClick={() => {
          setReportBusy(true);
          void api.workspaceAI('report', { title: report.title, description: report.summary }).then(result =>
            setReport(previous => previous === report ? { ...report, ai: result } : previous)).catch(failure => setError(errorMessage(failure))).finally(() => setReportBusy(false));
        }}>{reportBusy ? 'Generating…' : 'Summarize with AI'}</button>}
      </div>
    </div></Modal>}
    {manage && <Modal title="Capacity and team groups" close={() => { setManage(false); setPreview(undefined); }} width="record-modal"><div className="record-content workspace-stack">
      {error && <Notice error>{error}</Notice>}
      <div className="workspace-inline">
        <label className="button workspace-file-button">Import capacity workbook<input type="file" accept=".xlsm,.xlsx" onChange={event => {
          const file = event.target.files?.[0]; event.target.value = ''; setError('');
          if (file) void readCapacity(file, knownUsernames).then(setPreview).catch(failure => setError(errorMessage(failure)));
        }} /></label>
        <span className="muted">{capacity.length ? `${capacity.length} allocations loaded` : 'No allocations loaded'}</span>
      </div>
      {preview && <div className="workspace-stack">
        <Notice>{preview.length} allocations across {new Set(preview.map(row => row.team)).size} teams. Import replaces your current workbook data.</Notice>
        <div className="workspace-results">{preview.slice(0, 8).map((row, index) => <div key={index}>{row.team} · @{row.username} · {asPercent(row.allocation)}</div>)}</div>
        <button className="button primary" type="button" onClick={() => { setCapacity(preview); setPreview(undefined); }}>Import allocations</button>
      </div>}
      <div className="workspace-fields">
        <label>Team group name<input value={groupName} maxLength={80} onChange={event => setGroupName(event.target.value)} /></label>
        <label>Teams<Dropdown label="Teams" value={undefined} selectedValues={groupTeams}
          options={teams.map(team => ({ value: team, label: team }))}
          onChange={team => setGroupTeams(current => current.includes(team) ? current.filter(item => item !== team) : [...current, team])} /></label>
      </div>
      <div className="workspace-inline"><button className="button" type="button" disabled={!groupName.trim() || !groupTeams.length} onClick={() => {
        const name = groupName.trim();
        if (name !== editingGroup && Object.hasOwn(teamGroups, name)) { setError('Choose a unique team group name.'); return; }
        const next = Object.fromEntries(Object.entries(teamGroups).filter(([key]) => key !== editingGroup));
        setTeamGroups({ ...next, [name]: groupTeams });
        if (editingGroup && teamGroup === editingGroup) setTeamGroup(name);
        setGroupName(''); setGroupTeams([]); setEditingGroup(''); setError('');
      }}>Save team group</button></div>
      <div className="workspace-results">{Object.entries(teamGroups).map(([name, entries]) => <div key={name}>
        <strong>{name}</strong><p>{entries.join(', ')}</p><div className="workspace-inline">
          <TextLink onClick={() => { setEditingGroup(name); setGroupName(name); setGroupTeams(entries); }}>Edit</TextLink>
          <TextLink onClick={() => { setTeamGroups(Object.fromEntries(Object.entries(teamGroups).filter(([group]) => group !== name))); if (teamGroup === name) setTeamGroup(''); }}>Remove</TextLink>
        </div>
      </div>)}</div>
    </div></Modal>}
  </div>;
}
