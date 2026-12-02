import { Bookmark, CheckCheck, Clock, Flag, Inbox, LoaderCircle } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { api } from './api.ts';
import { useActivityFeed, useInboxActivity } from './desktop-notifications.tsx';
import { activityKey, issueKey, todoPage } from './model.ts';
import { snoozeReasons, useInboxSnooze } from './inbox-snooze.tsx';
import type { SnoozeReason } from './inbox-snooze.tsx';
import type { Todo } from './model.ts';
import { Card, errorMessage, Notice, Pager, SyncStatus, TabSearch, TodoList } from './ui.tsx';
import { usePreference, useRefreshShortcut } from './workspace-state.ts';

const filters = { all: 'All', pending: 'Pending', done: 'Done', saved: 'Saved', flagged: 'Flagged', snoozed: 'Snoozed' } as const;
type Filter = keyof typeof filters;
type Mark = 'saved' | 'flagged';
type MarkedTodo = { todo: Todo } & Partial<Record<Mark, number>>;
const marks = [
  { key: 'saved', icon: Bookmark, label: 'Save for later', remove: 'Remove from saved' },
  { key: 'flagged', icon: Flag, label: 'Flag for follow-up', remove: 'Remove follow-up flag' },
] as const;

export function ActivityInbox({ preference, revision, direct, onTodo }: {
  preference: string; revision: number; direct: boolean; onTodo: (todo: Todo) => void;
}) {
  const { isUnread, readTodo, readAllTodos } = useInboxActivity();
  const { entries, snooze, restore, dismiss } = useInboxSnooze();
  const [snoozeTodo, setSnoozeTodo] = useState<Todo>();
  const [snoozing, setSnoozing] = useState(false);
  const [snoozeError, setSnoozeError] = useState('');
  const [marked, saveMarked] = usePreference<Record<string, MarkedTodo>>(preference + ':inbox-marks', {});
  const [filter, setFilter] = useState<Filter>('all');
  const [page, setPage] = useState(1);
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState('');
  useEffect(() => {
    const next = draft.trim();
    if (next === query) return;
    const timer = setTimeout(() => { setQuery(next); setPage(1); }, 200);
    return () => clearTimeout(timer);
  }, [draft, query]);

  const localFilter = filter === 'saved' || filter === 'flagged' ? filter : undefined;
  const state = filter === 'done' || filter === 'all' ? filter : 'pending';
  const persisted = useMemo(() => Object.values(entries).sort((a, b) => b.at - a.at), [entries]);
  const snoozed = filter === 'snoozed';
  const showActiveInbox = filter === 'all' || filter === 'pending';
  const returned = useMemo(() => showActiveInbox ? todoPage(persisted
    .filter(entry => entry.returned && (state === 'all' || entry.todo.state === state))
    .map(entry => entry.todo), 1, false, query).items : [], [showActiveInbox, persisted, state, query]);
  const restored = page === 1 ? returned : [];
  const visible = useMemo(() => {
    if (!showActiveInbox) return undefined;
    const restoredKeys = new Set(returned.map(activityKey));
    return (todo: Todo) => {
      if (todo.ref?.kind !== 'merge_request') return true;
      const entry = entries[issueKey(todo.ref)];
      return !entry || (Boolean(entry.returned) && !restoredKeys.has(activityKey(todo)));
    };
  }, [showActiveInbox, entries, returned]);
  const feed = useActivityFeed(state, page, query, revision, !localFilter && !snoozed, visible);
  const data = snoozed ? todoPage(persisted.filter(entry => !entry.returned).map(entry => entry.todo), page, false, query) :
    localFilter ? todoPage(Object.values(marked)
    .filter(entry => entry[localFilter] !== undefined)
    .sort((a, b) => (b[localFilter] ?? 0) - (a[localFilter] ?? 0) || b.todo.id - a.todo.id)
    .map(entry => entry.todo), page, false, query) : feed.data;

  const refresh = async () => {
    if (refreshing || localFilter || snoozed) return;
    setRefreshing(true); setRefreshError('');
    try {
      if (!direct) await api.personal(true);
      await feed.reload();
    } catch (error) { setRefreshError(errorMessage(error)); }
    finally { setRefreshing(false); }
  };
  useRefreshShortcut(() => void refresh());

  const markKey = (todo: Todo) => direct ? activityKey(todo) : todo.id;
  const markFor = (todo: Todo) => marked[markKey(todo)] ?? (todo.action !== 'issue_created' ? marked[todo.id] : undefined);
  const toggle = (todo: Todo, mark: Mark) => {
    const key = markKey(todo);
    const entry = markFor(todo);
    const removing = entry?.[mark] !== undefined;
    const next = { ...marked };
    const updated = { ...entry, todo };
    if (removing) delete updated[mark];
    else updated[mark] = Date.now();
    if (todo.action !== 'issue_created') delete next[todo.id];
    if (updated.saved === undefined && updated.flagged === undefined) delete next[key];
    else next[key] = updated;
    saveMarked(next);
    if (removing && localFilter === mark && page > 1 && data?.items.length === 1) setPage(page - 1);
  };

  const applySnooze = async (reason: SnoozeReason) => {
    if (!snoozeTodo || snoozing) return;
    setSnoozeError(''); setSnoozing(true);
    try { await snooze(snoozeTodo, reason); setSnoozeTodo(undefined); }
    catch (error) { setSnoozeError(errorMessage(error)); }
    finally { setSnoozing(false); }
  };
  const entryFor = (todo: Todo) => todo.ref && entries[issueKey(todo.ref)];
  const open = (todo: Todo) => { readTodo(todo); onTodo(todo); };
  const emptyTitle = query ? direct ? 'No matching activity' : 'No matching to-dos' :
    snoozed ? 'No snoozed merge requests' : localFilter === 'saved' ? 'Nothing saved for later' : localFilter === 'flagged' ? 'Nothing flagged for follow-up' : undefined;
  const error = localFilter || snoozed ? undefined : refreshError || feed.error;
  return <Card title={snoozed ? filters.snoozed : localFilter ? filters[localFilter] : direct ? 'Activity' : 'To-dos'} icon={Inbox}
    action={<div className="table-actions"><TabSearch label={direct ? 'Search activity' : 'Search to-dos'} value={draft} onChange={setDraft} />
      {!localFilter && !snoozed && <SyncStatus loading={refreshing || feed.loading} error={error} updatedAt={feed.updatedAt} />}</div>}>
    <div className="activity-inbox-filters"><div className="segments" role="group" aria-label="To-do status">
      {(Object.keys(filters) as Filter[]).filter(value => direct || value !== 'snoozed').map(value => <button key={value} type="button" aria-pressed={filter === value}
        onClick={() => { setFilter(value); setPage(1); setRefreshError(''); setSnoozeTodo(undefined); setSnoozeError(''); }}>{filters[value]}</button>)}
    </div><button className="button" type="button" onClick={readAllTodos}><CheckCheck size={15} aria-hidden="true" /> Mark all as read</button></div>
    {snoozeTodo && <section className="record-card snooze-panel" aria-label="Snooze merge request">
      <h4>Snooze {snoozeTodo.title} until</h4>
      {snoozeError && <Notice error>{snoozeError}</Notice>}
      <div className="repo-actions">{(Object.keys(snoozeReasons) as SnoozeReason[]).map(reason =>
        <button key={reason} className="button" type="button" disabled={snoozing} onClick={() => void applySnooze(reason)}>{snoozeReasons[reason]}</button>)}
        <button className="button" type="button" disabled={snoozing} onClick={() => setSnoozeTodo(undefined)}>Cancel</button>
      </div>
    </section>}
    {restored.length > 0 && <section className="record-card" aria-label="Back in your inbox">
      <h4>Back in your inbox</h4>
      <TodoList items={restored} onTodo={open} showState={filter === 'all'} renderActions={todo => <div className="activity-inbox-actions">
        <small>{entryFor(todo)?.returned === 'manual' ? 'Restored' : snoozeReasons[entryFor(todo)!.baseline.kind]}</small>
        <button className="button small-button" type="button" onClick={() => dismiss(issueKey(todo.ref!))}>Dismiss</button>
      </div>} />
    </section>}
    {error && <Notice error action={<button className="text-link" type="button" onClick={() => void refresh()}>Try again</button>}>{error}</Notice>}
    {data ? <>{(data.items.length > 0 || !restored.length) && <TodoList items={data.items} onTodo={open} emptyTitle={emptyTitle} isUnread={isUnread} showState={filter === 'all'}
      renderActions={todo => <div className="activity-inbox-actions">
        {snoozed && todo.ref && entryFor(todo) && <>
          <small>{snoozeReasons[entryFor(todo)!.baseline.kind]}</small>
          <button className="button small-button" type="button" onClick={() => {
            restore(issueKey(todo.ref!));
            setFilter('all'); setPage(1);
          }}>Bring back</button>
        </>}
        {direct && showActiveInbox && todo.ref?.kind === 'merge_request' &&
          <button className="icon-button" type="button" aria-label="Snooze merge request" title="Snooze merge request"
            aria-expanded={snoozeTodo?.id === todo.id} disabled={snoozing}
            onClick={() => { setSnoozeError(''); setSnoozeTodo(snoozeTodo?.id === todo.id ? undefined : todo); }}><Clock size={16} aria-hidden="true" /></button>}
        {!snoozed && marks.map(({ key, icon: Icon, label, remove }) => {
          const pressed = markFor(todo)?.[key] !== undefined;
          return <button key={key} type="button" className={`icon-button inbox-${key}`} aria-label={label} aria-pressed={pressed}
            title={pressed ? remove : label} onClick={() => toggle(todo, key)}><Icon size={16} aria-hidden="true" /></button>;
        })}
      </div>} />}
      <Pager page={page} data={data} onPage={setPage} /></> : !error &&
      <div className="loading-inline pending-panel" role="status"><LoaderCircle size={17} className="spin" /> Loading…</div>}
  </Card>;
}
