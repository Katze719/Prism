import { ArrowDown, ArrowRight, AtSign, CalendarDays, Check, ChevronLeft, ChevronRight, Circle, CircleAlert, CircleDot, ExternalLink, GitMerge, GitPullRequest, Inbox, Layers3, Link2, ListTodo, LoaderCircle, Search } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { api } from './api.ts';
import { InlineMentions } from './mentions.tsx';
import type { ActivityWeek, DetailRef, Epic, Issue, MergeRequest, Page, Person, TimelineItem, Todo, Workload } from './model.ts';
import { activityKey, isOverdue, issueKey, todoTargetLabel } from './model.ts';

const shortDate = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', timeZone: 'UTC' });
export const dateLabel = (date: string | null) => date ? shortDate.format(new Date(date)) : '—';
export const num = (value: number) => value.toLocaleString('en');
export function relative(date: string) {
  const minutes = Math.round((Date.parse(date) - Date.now()) / 60_000);
  if (Math.abs(minutes) < 2) return 'just now';
  const format = new Intl.RelativeTimeFormat('en', { numeric: 'auto', style: 'short' });
  if (Math.abs(minutes) < 60) return format.format(minutes, 'minute');
  if (Math.abs(minutes) < 24 * 60) return format.format(Math.round(minutes / 60), 'hour');
  return format.format(Math.round(minutes / (24 * 60)), 'day');
}

export function SyncStatus({ loading, updatedAt, error, stale }: {
  loading?: boolean; updatedAt?: string | null; error?: boolean | string; stale?: boolean;
}) {
  const label = loading ? 'Syncing…' : error ? 'Sync failed' : updatedAt ?
    `${stale ? 'Last synced' : 'Synced'} ${relative(updatedAt)}` : stale ? 'Sync incomplete' : 'Waiting for sync';
  return <span className="sync-time" role="status" title={updatedAt ? new Date(updatedAt).toLocaleString() : undefined}>
    {loading ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> :
      <i className={`connection-dot${error || stale || !updatedAt ? ' offline' : ''}`} aria-hidden="true" />}
    {label}
  </span>;
}

export function Brand() {
  return <div className="brand">
    <svg className="prism-logo" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <path className="prism-logo-left" d="M16 2.5 2.5 26.5 14.5 21.4Z" />
      <path className="prism-logo-top" d="M16 2.5 14.5 21.4 29.2 26.5Z" />
      <path className="prism-logo-right" d="M14.5 21.4 29.2 26.5H2.5Z" />
    </svg>
    <span>Prism</span>
  </div>;
}

export function Avatar({ user, small }: { user: Person; small?: boolean }) {
  const [failedUrl, setFailedUrl] = useState<string>();
  const { avatarUrl } = user;
  return <span className={`avatar avatar-${user.id % 5}${small ? ' small' : ''}`} aria-hidden="true">
    {avatarUrl && avatarUrl !== failedUrl ? <img src={avatarUrl} alt="" loading="lazy" decoding="async"
      referrerPolicy="no-referrer" onError={() => setFailedUrl(avatarUrl)} /> :
      user.name.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase()}
  </span>;
}

export function Card({ title, icon: Icon, action, children, className = '' }: {
  title: string; icon?: LucideIcon; action?: ReactNode; children: ReactNode; className?: string;
}) {
  return <section className={`card ${className}`}><div className="card-head"><h2>{Icon && <Icon size={17} />} {title}</h2>{action}</div>{children}</section>;
}

export function TextLink({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return <button type="button" className="text-link" onClick={onClick}>{children}</button>;
}

export function TabSearch({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return <label className="search-input inline"><Search size={16} aria-hidden="true" />
    <input type="search" aria-label={label} placeholder={label} maxLength={200} value={value} onChange={event => onChange(event.target.value)} />
  </label>;
}

export function Stat({ icon: Icon, label, value, detail, tone, onClick }: {
  icon: LucideIcon; label: string; value: number | undefined; detail: string; tone: string; onClick?: () => void;
}) {
  const content = <><span className={`stat-icon ${tone}`}><Icon size={17} /></span>
    <span className="stat-label">{label}</span><strong>{value === undefined ? '—' : num(value)}</strong><small>{detail}</small></>;
  return onClick ? <button className="stat" type="button" onClick={onClick}>{content}</button> : <div className="stat">{content}</div>;
}

export function Empty({ icon: Icon = Inbox, title = 'Nothing here yet', detail }: { icon?: LucideIcon; title?: string; detail?: string }) {
  return <div className="empty"><span><Icon size={20} /></span><strong>{title}</strong>{detail && <p>{detail}</p>}</div>;
}

export function Notice({ children, error = false, action }: { children: ReactNode; error?: boolean; action?: ReactNode }) {
  return <div className={`notice ${error ? 'error' : ''}`} role={error ? 'alert' : 'status'}>
    <CircleAlert size={16} /><span>{children}</span>{action}
  </div>;
}

export const errorMessage = (error: unknown) => error instanceof Error ? error.message : typeof error === 'string' ? error : 'Prism could not complete the request.';

export function Tags({ values }: { values: string[] }) {
  return <div className="tags">{values.map(label => {
    const value = label.toLowerCase();
    const tone = value.includes('priority') || value.includes('bug') ? 'red' :
      value.includes('progress') ? 'blue' : value.includes('enhancement') ? 'purple' :
      value.includes('documentation') ? 'green' : 'neutral';
    return <span className={`tag ${tone}`} key={label}>{label}</span>;
  })}</div>;
}

export function IssueTable({ issues, onIssue, compact = false }: { issues: Issue[]; onIssue: (issue: Issue) => void; compact?: boolean }) {
  if (!issues.length) return <Empty icon={CircleDot} title="No matching issues" detail="Try a different filter or project." />;
  return <div className="table-scroll"><table className={`issue-table ${compact ? 'compact' : ''}`}>
    <thead><tr><th scope="col">Issue</th><th scope="col">Labels</th><th scope="col">{compact ? 'Due' : 'Due date'}</th>
      {!compact && <th scope="col">Assignee</th>}<th scope="col"><span className="sr-only">Open issue</span></th></tr></thead>
    <tbody>{issues.map(issue => <tr key={issueKey(issue)} onClick={() => onIssue(issue)}>
      <td><span className="issue-identity">
        {issue.state === 'closed' ? <Check size={16} className="issue-state closed" /> : <CircleDot size={16} className="issue-state" />}
        <span><button className="row-title" type="button" onClick={event => { event.stopPropagation(); onIssue(issue); }}><InlineMentions text={issue.title} /></button>
          <small>{issue.project} <span className="tiny-dot">·</span> #{issue.iid}</small></span>
      </span></td>
      <td><Tags values={issue.labels.slice(0, compact ? 2 : 3)} /></td>
      <td><span className={`due ${isOverdue(issue) ? 'overdue' : ''}`}>{dateLabel(issue.dueDate)}</span></td>
      {!compact && <td>{issue.assignees[0] ? <span className="assignee"><Avatar small user={issue.assignees[0]} />{issue.assignees[0].name}</span> : <span className="muted">Unassigned</span>}</td>}
      <td><ChevronRight className="row-chevron" size={15} /></td>
    </tr>)}</tbody>
  </table></div>;
}

const actions: Record<string, string> = {
  mentioned: 'mentioned you', directly_addressed: 'addressed you', assigned: 'assigned you',
  review_requested: 'requested your review', build_failed: 'Build failed', marked: 'Added to your To-do list',
  commented: 'commented', comment_reply: 'replied in your discussion', issue_created: 'created an issue',
};

function TodoTarget({ todo, showState }: { todo: Todo; showState?: boolean }) {
  const label = todoTargetLabel(todo);
  const Icon = label === 'Issue' ? CircleDot : label === 'Merge Request' ? GitPullRequest : undefined;
  const iid = todo.ref?.kind === 'merge_request' && label === 'Merge Request' ? ` !${todo.ref.iid}` :
    todo.ref?.kind === 'issue' && (label === 'Issue' || label === 'Work Item') ? ` #${todo.ref.iid}` : '';
  return <small className="todo-target">
    <span className="todo-target-kind">{Icon && <Icon size={12} aria-hidden="true" />}{label}{iid}</span>
    <span className="tiny-dot" aria-hidden="true">·</span><span className="todo-target-project" title={todo.project}>{todo.project}</span>
    {showState && todo.action !== 'issue_created' && <><span className="tiny-dot" aria-hidden="true">·</span><span>{todo.state === 'done' ? 'Done' : 'Pending'}</span></>}
  </small>;
}

export function TodoList({ items, onTodo, compact, emptyTitle, isUnread, showState, renderActions }: {
  items: Todo[]; onTodo: (todo: Todo) => void; compact?: boolean; emptyTitle?: string;
  isUnread?: (todo: Todo) => boolean; showState?: boolean; renderActions?: (todo: Todo) => ReactNode;
}) {
  if (!items.length) return <Empty icon={AtSign} title={emptyTitle ?? 'You’re all caught up'} detail={emptyTitle ? undefined : 'Items from GitLab will appear here.'} />;
  return <ul className={`feed ${compact ? 'compact-feed' : ''}`}>{items.map(todo => <li key={todo.action === 'issue_created' ? activityKey(todo) : todo.id} className={renderActions ? 'feed-row-with-actions' : undefined}>
    <button className="feed-row" onClick={() => onTodo(todo)} type="button">
      <Avatar user={todo.author} />
      <span className="feed-text"><span className="feed-by"><b>{todo.author.name}</b> {actions[todo.action] ?? todo.action.replaceAll('_', ' ')}</span>
        <strong><InlineMentions text={todo.title} /></strong><TodoTarget todo={todo} showState={showState} /></span>
      <span className="feed-time">{relative(todo.createdAt)}
        {isUnread ? isUnread(todo) && <><span className="activity-unread" aria-hidden="true" /><span className="sr-only">New activity</span></> :
          todo.state === 'pending' && <i className="unread" />}
      </span>
    </button>
    {renderActions?.(todo)}
  </li>)}</ul>;
}

export function MRList({ items, onMerge, renderStatus, emptyTitle = 'No open merge requests' }: {
  items: MergeRequest[]; onMerge: (item: MergeRequest) => void; emptyTitle?: string; renderStatus?: (item: MergeRequest) => ReactNode;
}) {
  if (!items.length) return <Empty icon={GitPullRequest} title={emptyTitle} />;
  return <ul className="feed merge-list">{items.map(item => <li key={item.id}>
    <button className="feed-row" onClick={() => onMerge(item)} type="button"><span className="event-icon purple"><GitPullRequest size={16} /></span>
      <span className="feed-text"><strong><InlineMentions text={item.title} /></strong><small>{item.project} · !{item.iid}</small></span>
      <Tags values={item.draft ? [...item.roles, 'Draft'] : item.roles} />{renderStatus?.(item)}<span className="feed-time">{relative(item.updatedAt)}</span>
      <ChevronRight size={15} className="row-chevron" />
    </button>
  </li>)}</ul>;
}

const timelineIcon = { issue: CircleDot, milestone: CalendarDays, mention: AtSign, merge: GitMerge };
export function Timeline({ items, onNavigate, emptyTitle = 'Your timeline is clear' }: {
  items: TimelineItem[]; onNavigate?: (target: DetailRef, noteId?: number) => void; emptyTitle?: string;
}) {
  if (!items.length) return <Empty icon={CalendarDays} title={emptyTitle} />;
  return <ul className="feed timeline">{items.map(item => {
    const Icon = timelineIcon[item.kind];
    const className = `event-icon ${item.kind === 'issue' ? 'blue' : item.kind === 'mention' ? 'orange' : 'purple'}`;
    const content = <><span className={className}><Icon size={16} /></span><span className="feed-text"><strong><InlineMentions text={item.title} /></strong><small><InlineMentions text={item.detail} /></small></span>
      <span className="feed-time">{dateLabel(item.date)}</span>{item.target && onNavigate ? <ChevronRight size={14} className="muted" /> :
        item.url && <ExternalLink size={14} className="muted" />}</>;
    const open = item.target && onNavigate ? () => onNavigate(item.target!, item.noteId) : item.url ? () => void api.open(item.url) : undefined;
    return <li key={item.id}>{open ? <button className="feed-row" onClick={open} type="button">{content}</button> : <div className="feed-row static">{content}</div>}</li>;
  })}</ul>;
}

export function Pager({ page, data, onPage, size = 25 }: { page: number; data: Page<unknown>; onPage: (page: number) => void; size?: number }) {
  if (!data.items.length && page === 1 && !data.hasMore) return null;
  const first = (page - 1) * size + 1;
  const last = first + data.items.length - 1;
  return <div className="pager"><span>{data.total !== null && data.items.length > 0 ? `${num(first)}–${num(last)} of ${num(data.total)}` : `Page ${page}`}</span>
    <div><button type="button" className="icon-button" aria-label="Previous page" disabled={page === 1} onClick={() => onPage(page - 1)}><ChevronLeft size={17} /></button>
      <button type="button" className="icon-button" aria-label="Next page" disabled={!data.hasMore} onClick={() => onPage(page + 1)}><ChevronRight size={17} /></button></div>
  </div>;
}

export function EpicList({ epics, onEpic, selected }: { epics: Epic[]; onEpic: (epic: Epic) => void; selected?: string }) {
  if (!epics.length) return <Empty icon={Layers3} title="No epics yet" />;
  return <ul className="epics">{epics.map(epic => {
    const key = issueKey(epic);
    const percent = epic.total ? Math.round(100 * epic.closed / epic.total) : 0;
    return <li key={key}><button className="epic-row" type="button" aria-current={selected === key || undefined} onClick={() => onEpic(epic)}>
      <span className="event-icon purple"><Layers3 size={17} /></span>
      <span className="epic-main"><strong>{epic.title}</strong><small>{epic.project} · #{epic.iid} · {epic.state === 'closed' ? 'Closed' : epic.dueDate ? `${epic.startDate ? dateLabel(epic.startDate) + ' – ' : 'Due '}${dateLabel(epic.dueDate)}` : epic.startDate ? `Starts ${dateLabel(epic.startDate)}` : 'Unscheduled'}</small>
        <span className="progress" role="progressbar" aria-label={epic.title + ' progress'} aria-valuenow={percent}><span style={{ width: percent + '%' }} /></span>
      </span><span className="epic-count"><b>{percent}%</b><small>{num(epic.closed)} / {num(epic.total)} closed</small></span>
      <ChevronRight size={15} className="row-chevron" />
    </button></li>;
  })}</ul>;
}

export function WorkloadList({ workload, onPerson }: { workload: Workload[]; onPerson: (id: number) => void }) {
  if (!workload.length) return <Empty icon={ListTodo} title="No open work" />;
  const max = workload[0].open;
  return <ul className="workload">{workload.map(row => <li key={row.person?.id ?? 0}>
    <button className="workload-row" type="button" onClick={() => onPerson(row.person?.id ?? 0)}>
      {row.person ? <Avatar small user={row.person} /> : <span className="event-icon neutral"><Circle size={14} /></span>}
      <span className="workload-name"><strong>{row.person?.name ?? 'Unassigned'}</strong><span className="progress"><span style={{ width: Math.round(row.open / max * 100) + '%' }} /></span></span>
      <span className="workload-numbers"><b>{num(row.open)}</b>{row.overdue > 0 && <small>{num(row.overdue)} overdue</small>}</span>
    </button>
  </li>)}</ul>;
}

export function ActivityChart({ weeks, medianDays }: { weeks: ActivityWeek[]; medianDays: number | null }) {
  const peak = Math.max(1, ...weeks.flatMap(week => [week.opened, week.closed]));
  return <div className="chart">
    <div className="chart-top"><div><strong>{medianDays === null ? '—' : `${medianDays.toFixed(1)}d`}</strong><small>Median time to close</small></div>
      <div className="chart-legend"><span><i />Created</span><span><i />Closed</span></div></div>
    <div className="chart-grid">
      {weeks.map(week => <div className="chart-column" key={week.week} title={`${dateLabel(week.week)}: ${week.opened} created, ${week.closed} closed`}>
        <div className="chart-pair"><span style={{ height: `${100 * week.opened / peak}%` }} /><span style={{ height: `${100 * week.closed / peak}%` }} /></div>
        <span>{dateLabel(week.week)}</span>
      </div>)}
    </div>
    <table className="sr-only"><caption>Issues per week</caption><thead><tr><th>Week</th><th>Created</th><th>Closed</th></tr></thead>
      <tbody>{weeks.map(week => <tr key={week.week}><td>{dateLabel(week.week)}</td><td>{week.opened}</td><td>{week.closed}</td></tr>)}</tbody>
    </table>
  </div>;
}

export const issueTerm = (issue: Issue) => `${issue.project} · #${issue.iid}`;

export const dependencyIcon = { related: Link2, blocks: ArrowRight, blocked_by: ArrowDown };
