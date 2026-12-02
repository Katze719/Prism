import { Bell } from 'lucide-react';
import { createContext, startTransition, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { api, desktop } from './api.ts';
import type { ActivitySnapshot, FollowedIssueProjects } from './desktop-activity.ts';
import { desktopEventKeys, desktopEvents, newDesktopTodos, subscribedEvent } from './desktop-notification-events.ts';
import type { DesktopChoices, DesktopEvent } from './desktop-notification-events.ts';
import { activityKey, todoPage } from './model.ts';
import type { Project, WorkRef, Todo } from './model.ts';
import { useCachedResource } from './resource.ts';
import { Card, errorMessage, Notice } from './ui.tsx';
import { usePreference } from './workspace-state.ts';

type InboxItem = Pick<Todo, 'id' | 'createdAt' | 'noteId'> & Partial<Pick<Todo, 'author' | 'action'>>;
type InboxReadState = { readThrough: number; opened: Record<string, true> };
type Destination = { ref?: WorkRef; noteId?: number; todo?: InboxItem };
type Settings = { enabled: boolean; choices: DesktopChoices };
type Progress = { checked: number; seen: Record<string, number>; unread?: boolean };
type Controls = {
  settings: Settings; save: (settings: Settings) => void; error: string; unread: boolean; readInbox: () => void;
  isUnread: (todo: InboxItem) => boolean; readTodo: (todo: InboxItem) => void; readAllTodos: () => void;
  activity: ActivitySnapshot; refreshActivity: () => Promise<void>; direct: boolean;
  followedIssueProjects: FollowedIssueProjects; followProjectIssues: (project: Project, enabled: boolean) => void;
};
const Context = createContext<Controls | undefined>(undefined);
const defaults: Settings = { enabled: false, choices: { assignments: 0, mentions: 0, reviewRequests: 0 } };
const interval = 60_000;

function send(account: string, title: string, body: string, destination: Destination = {}) {
  return invoke('prism_send_notification', { title, body, target: { ...destination, account } });
}

export function DesktopNotificationProvider({ account, viewerId, direct, connectionVersion, inboxOpen, onOpen, children }: {
  account: string; viewerId: number; direct: boolean; connectionVersion: number; inboxOpen: boolean;
  onOpen: (destination: Destination) => void; children: ReactNode;
}) {
  const key = account + ':desktop-notifications';
  const [settings, saveSettings] = usePreference(key, defaults);
  const [notificationProgress, saveProgress] = usePreference<Progress>(key + ':progress', { checked: 0, seen: {} });
  const [inboxRead, saveInboxRead] = usePreference<InboxReadState>(account + ':inbox-read', { readThrough: Date.now(), opened: {} });
  const [followedIssueProjects, saveFollowedIssueProjects] = usePreference<FollowedIssueProjects>(account + ':followed-issue-projects', {});
  const [error, setError] = useState('');
  const [activity, setActivity] = useState<ActivitySnapshot>({ loading: true });
  const activityItems = useRef(activity.data);
  activityItems.current = activity.data;
  const progress = useRef(notificationProgress);
  const inbox = useRef(inboxRead);
  const current = useRef(settings);
  const open = useRef(onOpen);
  open.current = onOpen;
  const commit = useRef(saveProgress);
  commit.current = saveProgress;
  const persist = useCallback((value: Progress) => { progress.current = value; commit.current(value); }, []);
  const storeInboxRead = useRef(saveInboxRead);
  storeInboxRead.current = saveInboxRead;
  const persistInbox = useCallback((value: InboxReadState) => { inbox.current = value; storeInboxRead.current(value); }, []);
  const isUnread = useCallback((todo: InboxItem) => Date.parse(todo.createdAt) > inbox.current.readThrough &&
    (todo.action === 'issue_created' || !inbox.current.opened[todo.id]) && (!direct || todo.author?.id !== viewerId && !inbox.current.opened[activityKey(todo)] &&
      !(todo.noteId && inbox.current.opened[-todo.noteId])), [direct, viewerId]);
  const readTodo = useCallback((todo: InboxItem) => {
    if (isUnread(todo)) persistInbox({ ...inbox.current, opened: { ...inbox.current.opened, [direct ? activityKey(todo) : todo.id]: true as const } });
  }, [direct, isUnread, persistInbox]);
  const readInbox = useCallback(() => {
    if (!direct && progress.current.unread) persist({ ...progress.current, unread: false });
  }, [direct, persist]);
  const readAllTodos = () => {
    if (direct) {
      const opened = { ...inbox.current.opened };
      for (const todo of activity.data ?? []) if (isUnread(todo)) opened[activityKey(todo)] = true;
      persistInbox({ ...inbox.current, opened });
    } else {
      persistInbox({ readThrough: Math.max(Date.now(), inbox.current.readThrough), opened: {} });
      readInbox();
    }
  };
  const eventKeys = direct ? desktopEventKeys : desktopEventKeys.filter(event => event !== 'comments' && event !== 'replies');
  const watching = desktop && settings.enabled && eventKeys.some(event => settings.choices[event] !== undefined);
  const refreshActivity = useCallback(async () => {
    try { await api.refreshDirectActivity(); }
    catch (value) { setActivity(previous => ({ ...previous, loading: false, error: errorMessage(value) })); }
  }, []);

  // Persist the initial cutoff even if no activity has been opened yet.
  useEffect(() => { persistInbox(inbox.current); }, [persistInbox]);
  useEffect(() => { if (inboxOpen) readInbox(); }, [inboxOpen, readInbox]);

  useEffect(() => {
    if (!direct) return;
    setActivity({ loading: true });
    let active = true;
    let stop: (() => void) | undefined;
    let retry: ReturnType<typeof setTimeout>;
    const observe = async () => {
      try {
        const unsubscribe = await api.observeDirectActivity(snapshot => {
          if (active) startTransition(() => setActivity(snapshot));
        }, followedIssueProjects);
        if (active) stop = unsubscribe;
        else unsubscribe();
      } catch (value) {
        if (!active) return;
        setActivity(previous => ({ ...previous, loading: false, error: errorMessage(value) }));
        retry = setTimeout(() => void observe(), 15_000);
      }
    };
    const reconnect = () => { if (stop) void refreshActivity(); };
    window.addEventListener('online', reconnect);
    void observe();
    return () => { active = false; stop?.(); clearTimeout(retry); window.removeEventListener('online', reconnect); };
  }, [direct, connectionVersion, refreshActivity, followedIssueProjects]);

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    const subscription = listen<Destination & { account: string }>('prism-notification-open', ({ payload }) => {
      if (active && payload.account === account) {
        if (payload.todo) readTodo(payload.todo);
        readInbox(); open.current(payload);
      }
    });
    void subscription.catch(() => undefined);
    return () => { active = false; void subscription.then(stop => stop()).catch(() => undefined); };
  }, [account, readInbox, readTodo]);

  useEffect(() => {
    if (!watching) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let delivered: { items: Todo[]; settings: Settings } | undefined;
    const remember = (items: Todo[]) => {
      const seen = { ...progress.current.seen };
      for (const item of items) seen[direct ? activityKey(item) : item.id] = Date.parse(item.createdAt);
      persist({ ...progress.current, seen, unread: progress.current.unread || !direct && items.some(isUnread) });
    };
    const poll = async () => {
      const started = Date.now();
      let delay = direct ? 5_000 : interval;
      try {
        const earliest = Math.min(...desktopEventKeys.flatMap(event => current.current.choices[event] ?? []));
        // Overlap polls to account for offset pagination while To-dos change state.
        const since = Math.max(earliest, started - 24 * 60 * interval, progress.current.checked - 2 * interval);
        const items = direct ? activityItems.current : await api.desktopTodos(since);
        if (!items || direct && delivered?.items === items && delivered.settings === current.current) return;
        if (!active || !current.current.enabled) return;
        const selection = current.current;
        const fresh = newDesktopTodos(items, selection.choices, progress.current.seen, viewerId, direct ? activityKey : undefined);
        if (fresh.length > 3) {
          await send(account, 'Prism · GitLab activity', `${fresh.length} new GitLab events. Open the Activity Inbox.`);
          if (!active) return;
          remember(fresh);
        } else for (const item of fresh) {
          if (!active || !current.current.enabled) return;
          const event = subscribedEvent(item, current.current.choices, viewerId);
          if (!event) continue;
          const label = desktopEvents[event];
          const body = [item.title, item.project === 'GitLab' ? '' : item.project].filter(Boolean).join(' · ');
          await send(account, `Prism · ${label}`, body || 'New activity in GitLab.', {
            ref: item.ref, noteId: item.noteId, todo: { id: item.id, noteId: item.noteId, createdAt: item.createdAt },
          });
          if (!active) return;
          remember([item]);
        }
        if (direct) delivered = { items, settings: selection };
        else persist({ ...progress.current, checked: started, seen: Object.fromEntries(Object.entries(progress.current.seen).filter(([, at]) => at >= since)) });
        setError('');
      } catch (value) {
        if (active) setError(errorMessage(value));
        if (direct) delay = 30_000;
      } finally {
        if (active) timer = setTimeout(() => void poll(), delay);
      }
    };
    timer = setTimeout(() => void poll(), 0);
    return () => { active = false; clearTimeout(timer); };
  }, [watching, direct, account, viewerId, connectionVersion, persist, isUnread]);

  const save = (value: Settings) => { current.current = value; saveSettings(value); setError(''); };
  const followProjectIssues = ({ id, path }: Project, enabled: boolean) => {
    const next = { ...followedIssueProjects };
    if (enabled) next[id] ??= { since: Date.now(), path };
    else delete next[id];
    saveFollowedIssueProjects(next);
  };
  const unread = direct ? activity.data?.some(isUnread) === true : notificationProgress.unread === true;
  return <Context.Provider value={{ settings, save, error, unread, readInbox, isUnread, readTodo, readAllTodos,
    activity, refreshActivity, direct, followedIssueProjects, followProjectIssues }}>{children}</Context.Provider>;
}

export function useInboxActivity() {
  const controls = useContext(Context);
  if (!controls) throw new Error('Activity Inbox is unavailable.');
  return controls;
}

export function useActivityFeed(state: Todo['state'] | 'all', page: number, query: string, revision: number, enabled = true,
  visible?: (todo: Todo) => boolean) {
  const { activity, refreshActivity, direct } = useInboxActivity();
  const legacy = useCachedResource(`personal-inbox:${state}:${page}:${query}`, () => api.todos('inbox', state, page, query),
    { enabled: enabled && !direct, refreshInterval: 30_000, revision });
  const data = useMemo(() => enabled && activity.data ? todoPage(activity.data.filter(item =>
    (state === 'all' || item.action !== 'issue_created' && item.state === state) && (!visible || visible(item))), page, false, query) : undefined,
    [activity.data, enabled, state, page, query, visible]);
  return direct ? { ...activity, data, reload: refreshActivity } : legacy;
}

export function DesktopNotificationSettings({ account }: { account: string }) {
  const controls = useContext(Context);
  const [test, setTest] = useState<{ message: string; error: boolean }>();
  const [testing, setTesting] = useState(false);
  if (!desktop || !controls) return null;
  const { settings, save, error, direct } = controls;
  const toggle = (enabled: boolean) => {
    const now = Date.now();
    const choices = enabled ? Object.fromEntries(Object.keys(settings.choices).map(event => [event, now])) : settings.choices;
    save({ enabled, choices });
  };
  const change = (event: DesktopEvent, selected: boolean) => {
    const choices = { ...settings.choices };
    if (selected) choices[event] = Date.now();
    else delete choices[event];
    save({ ...settings, choices });
  };
  const tryNotification = async () => {
    setTesting(true); setTest(undefined);
    try {
      await send(account, 'Prism · Test notification', 'Desktop notifications from Prism are ready.');
      setTest({ message: 'Test notification requested. Check your system notifications.', error: false });
    } catch (value) { setTest({ message: errorMessage(value), error: true }); }
    finally { setTesting(false); }
  };
  return <Card title="Desktop notifications" icon={Bell} className="desktop-notification-card"
    action={<button type="button" className="button" disabled={testing} onClick={() => void tryNotification()}>Send test notification</button>}>
    <div className="workspace-card-footer desktop-notification-options">
      <label className="checkbox"><input type="checkbox" checked={settings.enabled} onChange={event => toggle(event.target.checked)} /> Enable desktop notifications</label>
      <p className="muted">{direct ? 'Prism checks your GitLab activity while it is running, including when minimized.' :
        'Prism checks your GitLab to-dos about once a minute while it is running, including when minimized.'}</p>
      <fieldset aria-label="Desktop notification events">
        {desktopEventKeys.filter(event => direct || event !== 'comments' && event !== 'replies').map(event => <label className="checkbox" key={event}>
          <input type="checkbox" checked={settings.choices[event] !== undefined} onChange={input => change(event, input.target.checked)} /> {desktopEvents[event]}
        </label>)}
      </fieldset>
      {error && <Notice error>{error}</Notice>}
      {test && <Notice error={test.error}>{test.message}</Notice>}
    </div>
  </Card>;
}
