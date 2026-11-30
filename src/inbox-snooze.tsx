import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api, ApiError } from './api.ts';
import { issueKey } from './model.ts';
import type { Todo } from './model.ts';

export const snoozeReasons = {
  pipeline: 'Pipeline passes',
  reply: 'Someone replies',
  commit: 'New commit arrives',
} as const;
export type SnoozeReason = keyof typeof snoozeReasons;
type ReplyBaseline = { id: number; createdAt: string } | null;
type Baseline =
  | { kind: 'pipeline'; passedPipeline: number | null }
  | { kind: 'reply'; reply: ReplyBaseline }
  | { kind: 'commit'; head: string | null };
type Snoozed = { todo: Todo; baseline: Baseline; at: number; returned?: 'event' | 'manual' };
type Entries = Record<string, Snoozed>;

function read(key: string): Entries {
  try { return (JSON.parse(localStorage.getItem(key) ?? '{}') as Entries | null) ?? {}; }
  catch { return {}; }
}

const InboxSnooze = createContext<{
  entries: Entries;
  snooze: (todo: Todo, reason: SnoozeReason) => Promise<void>;
  restore: (id: string) => void;
  dismiss: (id: string) => void;
}>({
  entries: {}, snooze: async () => {}, restore: () => {}, dismiss: () => {},
});

export const useInboxSnooze = () => useContext(InboxSnooze);

export function InboxSnoozeProvider({ account, viewer, children }: { account: string; viewer: number; children: ReactNode }) {
  const storage = account + ':inbox-snooze';
  const [entries, setEntries] = useState<Entries>(() => read(storage));
  const live = useRef(entries);
  const update = (operation: (current: Entries) => Entries) => {
    const next = operation(live.current);
    if (next === live.current) return;
    live.current = next;
    try { localStorage.setItem(storage, JSON.stringify(next)); } catch { /* Continue in memory when storage is full. */ }
    setEntries(next);
  };
  const remove = (current: Entries, key: string) => {
    const next = { ...current };
    delete next[key];
    return next;
  };
  const snooze = async (todo: Todo, reason: SnoozeReason) => {
    const ref = todo.ref;
    if (ref?.kind !== 'merge_request') return;
    let baseline: Baseline;
    if (reason === 'reply') baseline = { kind: reason, reply: await api.mergeReplyBaseline(ref) };
    else {
      const { head, pipeline } = await api.mergeActivity(ref);
      baseline = reason === 'commit' ? { kind: reason, head } : {
        kind: reason, passedPipeline: pipeline?.status === 'success' ? pipeline.id : null,
      };
    }
    update(current => ({ ...current, [issueKey(ref)]: { todo, baseline, at: Date.now() } }));
  };

  const tracking = Object.values(entries).some(entry => !entry.returned);
  useEffect(() => {
    if (!tracking) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    let cursor = 0;
    const inspect = async ([key, entry]: [string, Snoozed]) => {
      const ref = entry.todo.ref;
      if (!ref || signal.aborted) return;
      const { baseline } = entry;
      try {
        let resume: boolean;
        if (baseline.kind === 'reply') resume = await api.hasMergeReply(ref, viewer, baseline.reply, signal);
        else {
          const { head, pipeline } = await api.mergeActivity(ref, signal, true);
          resume = baseline.kind === 'commit' ? Boolean(head && head !== baseline.head) :
            pipeline?.status === 'success' && pipeline.id !== baseline.passedPipeline;
        }
        if (resume && !signal.aborted) update(current => current[key] === entry ?
          { ...current, [key]: { ...entry, returned: 'event' } } : current);
      } catch (error) {
        if (!signal.aborted && error instanceof ApiError && [403, 404].includes(error.status)) {
          update(current => current[key] === entry ? remove(current, key) : current);
        }
      }
    };
    const poll = async () => {
      const targets = Object.entries(live.current).filter(([, entry]) => !entry.returned);
      const count = Math.min(6, targets.length);
      const batch = Array.from({ length: count }, (_, n) => targets[(cursor + n) % targets.length]);
      cursor = count === targets.length ? 0 : (cursor + count) % targets.length;
      for (let n = 0; n < batch.length && !signal.aborted; n += 2) await Promise.all(batch.slice(n, n + 2).map(inspect));
      if (!signal.aborted) timer = setTimeout(poll, 30_000);
    };
    timer = setTimeout(poll, 15_000);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [tracking, viewer, storage]);

  return <InboxSnooze.Provider value={{ entries, snooze,
    restore: key => update(current => current[key] && !current[key].returned ?
      { ...current, [key]: { ...current[key], returned: 'manual' } } : current),
    dismiss: key => update(current => remove(current, key)),
  }}>{children}</InboxSnooze.Provider>;
}
