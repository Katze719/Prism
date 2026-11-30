import { Bell } from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { api, desktop } from './api.ts';
import { desktopEvent, desktopEventKeys, desktopEvents, newDesktopTodos } from './desktop-notification-events.ts';
import type { DesktopChoices, DesktopEvent } from './desktop-notification-events.ts';
import type { WorkRef, Todo } from './model.ts';
import { Card, errorMessage, Notice } from './ui.tsx';
import { usePreference } from './workspace-state.ts';

type InboxItem = Pick<Todo, 'id' | 'createdAt'>;
type InboxReadState = { readThrough: number; opened: Record<number, true> };
type Destination = { ref?: WorkRef; noteId?: number; todo?: InboxItem };
type Settings = { enabled: boolean; choices: DesktopChoices };
type Progress = { checked: number; seen: Record<number, number>; unread?: boolean };
type Controls = {
  settings: Settings; save: (settings: Settings) => void; error: string; unread: boolean; readInbox: () => void;
  isUnread: (todo: InboxItem) => boolean; readTodo: (todo: InboxItem) => void; readAllTodos: () => void;
};
const Context = createContext<Controls | undefined>(undefined);
const defaults: Settings = { enabled: false, choices: { assignments: 0, mentions: 0, reviewRequests: 0 } };
const interval = 60_000;

function send(account: string, title: string, body: string, destination: Destination = {}) {
  return invoke('prism_send_notification', { title, body, target: { ...destination, account } });
}

export function DesktopNotificationProvider({ account, viewerId, inboxOpen, onOpen, children }: {
  account: string; viewerId: number; inboxOpen: boolean; onOpen: (destination: Destination) => void; children: ReactNode;
}) {
  const key = account + ':desktop-notifications';
  const [settings, saveSettings] = usePreference(key, defaults);
  const [notificationProgress, saveProgress] = usePreference<Progress>(key + ':progress', { checked: 0, seen: {} });
  const [inboxRead, saveInboxRead] = usePreference<InboxReadState>(account + ':inbox-read', { readThrough: Date.now(), opened: {} });
  const [error, setError] = useState('');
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
  const isUnread = useCallback((todo: InboxItem) => Date.parse(todo.createdAt) > inbox.current.readThrough && !inbox.current.opened[todo.id], []);
  const readTodo = useCallback((todo: InboxItem) => {
    if (isUnread(todo)) persistInbox({ ...inbox.current, opened: { ...inbox.current.opened, [todo.id]: true } });
  }, [isUnread, persistInbox]);
  const readInbox = useCallback(() => {
    if (progress.current.unread) persist({ ...progress.current, unread: false });
  }, [persist]);
  const readAllTodos = () => {
    persistInbox({ readThrough: Math.max(Date.now(), inbox.current.readThrough), opened: {} });
    readInbox();
  };
  const watching = desktop && settings.enabled && desktopEventKeys.some(event => settings.choices[event] !== undefined);

  // Persist the initial cutoff even if no activity has been opened yet.
  useEffect(() => { persistInbox(inbox.current); }, [persistInbox]);
  useEffect(() => { if (inboxOpen) readInbox(); }, [inboxOpen, readInbox]);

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
    const remember = (items: Todo[]) => {
      const seen = { ...progress.current.seen };
      for (const item of items) seen[item.id] = Date.parse(item.createdAt);
      persist({ ...progress.current, seen, unread: progress.current.unread || items.some(isUnread) });
    };
    const poll = async () => {
      const started = Date.now();
      try {
        const earliest = Math.min(...desktopEventKeys.flatMap(event => current.current.choices[event] ?? []));
        // Overlap polls to account for offset pagination while To-dos change state.
        const since = Math.max(earliest, started - 24 * 60 * interval, progress.current.checked - 2 * interval);
        const items = await api.desktopTodos(since);
        if (!active || !current.current.enabled) return;
        const fresh = newDesktopTodos(items, current.current.choices, progress.current.seen, viewerId);
        if (fresh.length > 3) {
          await send(account, 'Prism · GitLab activity', `${fresh.length} new GitLab events. Open the Activity Inbox.`);
          if (!active) return;
          remember(fresh);
        } else for (const item of fresh) {
          if (!active || !current.current.enabled || current.current.choices[desktopEvent(item.action)] === undefined) continue;
          const label = desktopEvents[desktopEvent(item.action)];
          const body = [item.title, item.project === 'GitLab' ? '' : item.project].filter(Boolean).join(' · ');
          await send(account, `Prism · ${label}`, body || 'New activity in GitLab.', {
            ref: item.ref, noteId: item.noteId, todo: { id: item.id, createdAt: item.createdAt },
          });
          if (!active) return;
          remember([item]);
        }
        persist({ ...progress.current, checked: started, seen: Object.fromEntries(Object.entries(progress.current.seen).filter(([, at]) => at >= since)) });
        setError('');
      } catch (value) {
        if (active) setError(errorMessage(value));
      } finally {
        if (active) timer = setTimeout(() => void poll(), interval);
      }
    };
    timer = setTimeout(() => void poll(), 0);
    return () => { active = false; clearTimeout(timer); };
  }, [watching, account, viewerId, persist, isUnread]);

  const save = (value: Settings) => { current.current = value; saveSettings(value); setError(''); };
  return <Context.Provider value={{ settings, save, error, unread: notificationProgress.unread === true, readInbox, isUnread, readTodo, readAllTodos }}>{children}</Context.Provider>;
}

export function useInboxActivity() {
  const controls = useContext(Context);
  if (!controls) throw new Error('Activity Inbox is unavailable.');
  return controls;
}

export function DesktopNotificationSettings({ account }: { account: string }) {
  const controls = useContext(Context);
  const [test, setTest] = useState<{ message: string; error: boolean }>();
  const [testing, setTesting] = useState(false);
  if (!desktop || !controls) return null;
  const { settings, save, error } = controls;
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
      <p className="muted">Prism checks your GitLab to-dos about once a minute while it is running, including when minimized.</p>
      <fieldset aria-label="Desktop notification events">
        {desktopEventKeys.map(event => <label className="checkbox" key={event}>
          <input type="checkbox" checked={settings.choices[event] !== undefined} onChange={input => change(event, input.target.checked)} /> {desktopEvents[event]}
        </label>)}
      </fieldset>
      {error && <Notice error>{error}</Notice>}
      {test && <Notice error={test.error}>{test.message}</Notice>}
    </div>
  </Card>;
}
