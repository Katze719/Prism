import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from './api.ts';
import { errorMessage } from './ui.tsx';
import type { NotificationEvent, NotificationSnapshot } from './workspace-integrations.ts';

type Entry = { data?: NotificationSnapshot; error?: string; busy?: boolean; at?: number };
type Notifications = {
  entry: (project: number) => Entry;
  sync: (project: number, refresh?: boolean) => Promise<void>;
  edit: (project: number, event?: NotificationEvent, enabled?: boolean) => Promise<void>;
};
const Context = createContext<Notifications | null>(null);
export const freshness = 5 * 60_000;

export function NotificationProvider({ children }: { children: ReactNode }) {
  const entries = useRef(new Map<number, Entry>());
  const [, setVersion] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setVersion(value => value + 1), 60_000);
    return () => clearInterval(timer);
  }, []);
  const entry = (project: number) => entries.current.get(project) ?? {};
  const save = (id: number, value: Entry) => { entries.current.set(id, value); setVersion(value => value + 1); };
  const run = async (id: number, read: () => Promise<NotificationSnapshot>) => {
    const current = entry(id);
    if (current.busy) return;
    save(id, { ...current, busy: true, error: undefined });
    try { save(id, { data: await read(), at: Date.now() }); }
    catch (error) { save(id, { data: current.data, error: errorMessage(error) }); }
  };
  const sync = (project: number, refresh = true) => {
    const current = entry(project);
    if (!refresh && (current.at ?? 0) + freshness > Date.now()) return Promise.resolve();
    return run(project, () => api.projectNotification(project));
  };
  const edit = (project: number, event?: NotificationEvent, enabled?: boolean) => {
    const current = entry(project);
    if (!current.data || !current.at || current.at + freshness <= Date.now()) return Promise.resolve();
    return run(project, () => api.editProjectNotification(project, { expectedVersion: current.data!.version, event, enabled }));
  };
  return <Context.Provider value={{ entry, sync, edit }}>{children}</Context.Provider>;
}

export function useNotifications() {
  const value = useContext(Context);
  if (!value) throw new Error('Notification workspace is unavailable.');
  return value;
}
