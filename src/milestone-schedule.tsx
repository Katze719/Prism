import { CalendarDays, CalendarRange, ChevronRight, List, LoaderCircle } from 'lucide-react';
import { useState } from 'react';
import type { CSSProperties } from 'react';
import { api } from './api.ts';
import { mapLimit } from './concurrency.ts';
import { Dropdown } from './dropdown.tsx';
import type { Milestone, MilestoneRef } from './model.ts';
import { matchesTabQuery, milestoneRef, pageOf } from './model.ts';
import { useCachedResource } from './resource.ts';
import { Card, Empty, Notice, Pager, TabSearch } from './ui.tsx';

const dayMs = 86_400_000;
const pageSize = 12;
const shortDate = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const fullDate = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' });
const stepSizes = [1, 2, 7, 14, 28, 56, 91, 182, 364];

function dayNumber(value: string | null) {
  if (!value) return null;
  const day = Date.parse(`${value}T00:00:00Z`) / dayMs;
  return Number.isFinite(day) ? day : null;
}

function rangeOf(milestones: Milestone[], today: number) {
  const dates = milestones.flatMap(item => [dayNumber(item.startDate), dayNumber(item.dueDate)]).filter(day => day !== null);
  if (!dates.length) return null;
  const earliest = Math.min(...dates);
  const latest = Math.max(...dates);
  const first = today >= earliest - 7 ? Math.min(earliest, today) : earliest;
  const last = today <= latest + 7 ? Math.max(latest, today) : latest;
  const interval = (last - first + 1) / 6;
  const step = stepSizes.find(size => size >= interval) ?? Math.ceil(interval / 7) * 7;
  const start = step < 7 ? first : first - (new Date(first * dayMs).getUTCDay() + 6) % 7;
  const columns = Math.max(4, Math.ceil((last - start + 1) / step));
  return { start, days: columns * step, step, columns };
}

type Range = NonNullable<ReturnType<typeof rangeOf>>;
type Progress = { done: number; total: number };
const percentAt = (day: number, range: Range) => `${(day - range.start) / range.days * 100}%`;
const milestoneKey = (item: Milestone) => `${item.scope?.namespace}:${item.scope?.ownerId}:${item.id}`;
const scopeLabel = (item: Milestone) => item.scope?.namespace === 'group' ? 'Group milestone' : 'Project milestone';

function scheduleLabel(item: Milestone) {
  const start = dayNumber(item.startDate);
  const end = dayNumber(item.dueDate);
  if (start !== null && end !== null && start <= end) return fullDate.formatRange(start * dayMs, end * dayMs);
  if (start !== null && end !== null) return `Due ${fullDate.format(end * dayMs)} · Before start date`;
  if (start !== null) return `Starts ${fullDate.format(start * dayMs)} · No due date`;
  return end !== null ? `Due ${fullDate.format(end * dayMs)}` : 'No dates set';
}

function MilestoneTrack({ item, range, today, progress, open }: {
  item: Milestone; range: Range | null; today: number; progress?: Progress | null; open: () => void;
}) {
  const start = dayNumber(item.startDate);
  const due = dayNumber(item.dueDate);
  const overdue = item.state !== 'closed' && due !== null && due < today;
  const state = item.state === 'closed' ? 'closed' : overdue ? 'overdue' : 'active';
  const date = due ?? start;
  const isSpan = start !== null && due !== null && start <= due;
  const filled = progress?.total ? Math.round(100 * progress.done / progress.total) : 0;
  const label = scheduleLabel(item);
  return <div className="gantt-row" role="row">
    <div className="gantt-name" role="rowheader"><button type="button" className="row-title" disabled={!item.scope} onClick={open}>
      <span><i className={`gantt-status ${state}`} aria-hidden="true" /><strong title={item.title}>{item.title}</strong></span>
      <span className="sr-only">{scopeLabel(item)} · {state}</span>
      <small>{label}</small>
    </button></div>
    <div role="cell" className="gantt-track">
      {range && today >= range.start && today < range.start + range.days && <span className="gantt-today-line" style={{ left: percentAt(today + .5, range) }} aria-hidden="true" />}
      {range && date !== null ? <button type="button" disabled={!item.scope} onClick={open}
        aria-label={`${item.title}, ${label}`} title={`${item.title} · ${label}`} className={`gantt-bar ${isSpan ? 'gantt-span' : 'gantt-point'} ${state}`}
        style={isSpan ? { left: percentAt(start, range), width: `${(due - start + 1) / range.days * 100}%` } : { left: percentAt(date + .5, range) }}>
        {isSpan && <span style={{ width: `${filled}%` }} />}
      </button> : <span className="gantt-no-date">No dates set</span>}
    </div>
    <div className="gantt-progress" role="cell">
      {progress ? <><strong>{progress.total ? `${filled}%` : '—'}</strong><small>{progress.done}/{progress.total} issues</small></> :
        <small>{progress === null ? 'Unavailable' : 'Loading…'}</small>}
    </div>
  </div>;
}

function MilestoneGantt({ milestones, version, onOpen }: { milestones: Milestone[]; version: string; onOpen: (ref: MilestoneRef) => void }) {
  const [page, setPage] = useState(1);
  const currentPage = Math.min(page, Math.max(1, Math.ceil(milestones.length / pageSize)));
  const rows = pageOf(milestones, currentPage, pageSize);
  const today = new Date();
  const currentDay = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()) / dayMs;
  const range = rangeOf(rows.items, currentDay);
  const progress = useCachedResource(`milestone-progress:${rows.items.map(milestoneKey).join(',')}`, async () => {
    const items = await mapLimit(rows.items, 3, async (item) => {
      const ref = milestoneRef(item);
      if (!ref) return null;
      try {
        const { issues } = await api.milestoneItems(ref, item.title);
        return { done: issues.filter(issue => issue.state === 'closed').length, total: issues.length };
      } catch { return null; }
    });
    return new Map(rows.items.map((item, index) => [milestoneKey(item), items[index]]));
  }, { revision: version });
  const open = (item: Milestone) => { const ref = milestoneRef(item); if (ref) onOpen(ref); };
  const todayInRange = range && currentDay >= range.start && currentDay < range.start + range.days;
  return <>
    <div className="gantt-scroll" role="region" aria-label="Milestone timeline" tabIndex={0}>
      <div className="gantt" role="table" aria-label="Milestone schedule" style={{ '--gantt-interval': `${100 / (range?.columns ?? 4)}%` } as CSSProperties}>
        <div className="gantt-row gantt-header" role="row">
          <span className="gantt-name" role="columnheader">Milestone</span>
          <div className="gantt-axis" role="columnheader" aria-label="Timeline dates">
            {range && <div className="gantt-ticks" style={{ gridTemplateColumns: `repeat(${range.columns}, minmax(0, 1fr))` }}>
              {Array.from({ length: range.columns }, (_, index) => {
                const timestamp = (range.start + index * range.step) * dayMs;
                return <span key={timestamp} title={fullDate.format(timestamp)}>{range.days > 365 ? fullDate.format(timestamp) : shortDate.format(timestamp)}</span>;
              })}
            </div>}
            {todayInRange && <span className="gantt-today" style={{ left: percentAt(currentDay + .5, range) }}>Today</span>}
          </div>
          <span className="gantt-progress" role="columnheader">Issue progress</span>
        </div>
        {rows.items.map(item => <MilestoneTrack key={milestoneKey(item)} item={item} range={range} today={currentDay}
          progress={progress.data?.get(milestoneKey(item))} open={() => open(item)} />)}
      </div>
    </div>
    <div className="gantt-legend">
      <span><i className="gantt-status active" /> Active</span><span><i className="gantt-status overdue" /> Overdue</span>
      <span><i className="gantt-status closed" /> Closed</span><span><i className="gantt-marker" /> Single date</span>
      {progress.data && [...progress.data.values()].some(item => item === null) &&
        <button className="text-link" type="button" onClick={progress.reload}>Retry issue progress</button>}
    </div>
    {milestones.length > pageSize && <Pager page={currentPage} size={pageSize} data={rows} onPage={setPage} />}
  </>;
}

export function MilestoneSchedule({ milestones, version, error, retry, onOpen }: {
  milestones?: Milestone[]; version: string; error?: string; retry: () => void; onOpen: (ref: MilestoneRef) => void;
}) {
  const [view, setView] = useState<'gantt' | 'list'>('gantt');
  const [status, setStatus] = useState<'all' | 'active' | 'closed'>('all');
  const [query, setQuery] = useState('');
  const visible = milestones?.filter(item => (status === 'all' || (item.state ?? 'active') === status) &&
    matchesTabQuery(query, item.title, scopeLabel(item), item.url));
  return <Card title="GitLab milestones" icon={CalendarDays} className="milestone-schedule" action={
    <div className="table-actions milestone-actions">
      <TabSearch label="Search milestones" value={query} onChange={setQuery} />
      <Dropdown label="Milestone status" value={status} onChange={setStatus} options={[
        { value: 'all', label: 'All milestones' }, { value: 'active', label: 'Active' }, { value: 'closed', label: 'Closed' },
      ]} />
      <div className="segments" role="group" aria-label="Milestone view">
        <button type="button" aria-pressed={view === 'gantt'} onClick={() => setView('gantt')}><CalendarRange size={15} /> Gantt</button>
        <button type="button" aria-pressed={view === 'list'} onClick={() => setView('list')}><List size={15} /> List</button>
      </div>
    </div>
  }>
    {error && <Notice error action={<button className="button small-button" type="button" onClick={retry}>Retry</button>}>{error}</Notice>}
    {!visible && !error && <p className="gantt-loading loading-inline" role="status"><LoaderCircle className="spin" size={16} /> Loading milestones…</p>}
    {visible && !visible.length && <Empty icon={CalendarDays} title={query.trim() ? 'No matching milestones' : status === 'all' ? 'No milestones yet' : `No ${status} milestones`} />}
    {visible && visible.length > 0 && (view === 'gantt' ? <MilestoneGantt key={status + ':' + query.trim()} milestones={visible} version={version} onOpen={onOpen} /> :
      <ul className="feed">{visible.map(item => {
        const ref = milestoneRef(item);
        return <li key={milestoneKey(item)}><button className="feed-row" type="button" disabled={!ref} onClick={() => ref && onOpen(ref)}>
          <span className="event-icon purple"><CalendarDays size={16} /></span>
          <span className="feed-text"><strong>{item.title}</strong><small>{scopeLabel(item)} · {item.state === 'closed' ? 'Closed' : 'Active'}</small></span>
          <span className="feed-time">{scheduleLabel(item)}</span><ChevronRight className="row-chevron" size={15} />
        </button></li>;
      })}</ul>)}
  </Card>;
}
