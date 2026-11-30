import { Bookmark, CheckCheck, Flag, Inbox, LoaderCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from './api.ts';
import { useInboxActivity } from './desktop-notifications.tsx';
import { todoPage } from './model.ts';
import type { Todo } from './model.ts';
import { useResource } from './resource.ts';
import { Card, errorMessage, Notice, Pager, TabSearch, TodoList } from './ui.tsx';
import { usePreference, useRefreshShortcut } from './workspace-state.ts';

const filters = { pending: 'Pending', done: 'Done', saved: 'Saved', flagged: 'Flagged' } as const;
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
  const [marked, saveMarked] = usePreference<Record<number, MarkedTodo>>(preference + ':inbox-marks', {});
  const [filter, setFilter] = useState<Filter>('pending');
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
  const state = filter === 'done' ? 'done' : 'pending';
  const feed = useResource(`personal-inbox:${state}:${page}:${query}:${revision}`,
    () => api.todos('inbox', state, page, query), !localFilter, 30_000);
  const data = localFilter ? todoPage(Object.values(marked)
    .filter(entry => entry[localFilter] !== undefined)
    .sort((a, b) => (b[localFilter] ?? 0) - (a[localFilter] ?? 0) || b.todo.id - a.todo.id)
    .map(entry => entry.todo), page, false, query) : feed.data;

  const refresh = async () => {
    if (refreshing || localFilter) return;
    setRefreshing(true); setRefreshError('');
    try {
      if (direct) await api.refreshPersonal();
      else await api.personal(true);
      feed.reload();
    } catch (error) { setRefreshError(errorMessage(error)); }
    finally { setRefreshing(false); }
  };
  useRefreshShortcut(() => void refresh());

  const toggle = (todo: Todo, mark: Mark) => {
    const entry = marked[todo.id];
    const removing = entry?.[mark] !== undefined;
    const next = { ...marked };
    const updated = { ...entry, todo };
    if (removing) delete updated[mark];
    else updated[mark] = Date.now();
    if (updated.saved === undefined && updated.flagged === undefined) delete next[todo.id];
    else next[todo.id] = updated;
    saveMarked(next);
    if (removing && localFilter === mark && page > 1 && data?.items.length === 1) setPage(page - 1);
  };

  const emptyTitle = query ? 'No matching to-dos' :
    localFilter === 'saved' ? 'Nothing saved for later' : localFilter === 'flagged' ? 'Nothing flagged for follow-up' : undefined;
  const error = localFilter ? undefined : refreshError || feed.error;
  return <Card title={localFilter ? filters[localFilter] : 'To-dos'} icon={Inbox}
    action={<TabSearch label="Search to-dos" value={draft} onChange={setDraft} />}>
    <div className="activity-inbox-filters"><div className="segments" role="group" aria-label="To-do status">
      {(Object.keys(filters) as Filter[]).map(value => <button key={value} type="button" aria-pressed={filter === value}
        onClick={() => { setFilter(value); setPage(1); setRefreshError(''); }}>{filters[value]}</button>)}
    </div><button className="button" type="button" onClick={readAllTodos}><CheckCheck size={15} aria-hidden="true" /> Mark all as read</button></div>
    {error && <Notice error action={<button className="text-link" type="button" onClick={() => void refresh()}>Try again</button>}>{error}</Notice>}
    {data ? <><TodoList items={data.items} onTodo={todo => { readTodo(todo); onTodo(todo); }} emptyTitle={emptyTitle} isUnread={isUnread}
      renderActions={todo => <div className="activity-inbox-actions">
        {marks.map(({ key, icon: Icon, label, remove }) => {
          const pressed = marked[todo.id]?.[key] !== undefined;
          return <button key={key} type="button" className={`icon-button inbox-${key}`} aria-label={label} aria-pressed={pressed}
            title={pressed ? remove : label} onClick={() => toggle(todo, key)}><Icon size={16} aria-hidden="true" /></button>;
        })}
      </div>} />
      <Pager page={page} data={data} onPage={setPage} /></> : !error &&
      <div className="loading-inline pending-panel" role="status"><LoaderCircle size={17} className="spin" /> Loading…</div>}
  </Card>;
}
