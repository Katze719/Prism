import { createContext, createElement, startTransition, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode, SetStateAction } from 'react';
import { ApiError } from './api.ts';
import { errorMessage } from './ui.tsx';

type Snapshot<T> = { data?: T; updatedAt?: string };
type ResourceState<T> = Snapshot<T> & { key: string; request: string; loading: boolean; error?: string; denied?: boolean };
type Loader<T> = (publish: (data: T) => void, signal: AbortSignal) => Promise<T>;
type Options = { enabled?: boolean; refreshInterval?: number; revision?: string | number; keepComplete?: boolean };
const ResourceCache = createContext<Map<string, Snapshot<unknown>> | undefined>(undefined);

export function WorkspaceResourceCache({ children }: { children: ReactNode }) {
  const [cache] = useState(() => new Map<string, Snapshot<unknown>>());
  return createElement(ResourceCache.Provider, { value: cache }, children);
}

export function useResource<T>(key: string, load: Loader<T>, enabled = true, refreshInterval = 0) {
  return useResourceRequest(key, load, { enabled, refreshInterval });
}

export function useCachedResource<T>(key: string, load: Loader<T>, options: Options = {}) {
  return useResourceRequest(key, load, options, useContext(ResourceCache));
}

function useResourceRequest<T>(key: string, load: Loader<T>, { enabled = true, refreshInterval = 0, revision = 0, keepComplete = false }: Options,
  cache?: Map<string, Snapshot<unknown>>) {
  const [value, setValue] = useState<ResourceState<T>>();
  const [version, setVersion] = useState(0);
  const request = `${revision}:${version}`;
  const reload = useCallback(() => setVersion(n => n + 1), []);
  const loader = useRef(load);
  loader.current = load;
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    let loading = false;
    let timer: ReturnType<typeof setTimeout>;
    const cached = () => cache?.get(key) as Snapshot<T> | undefined;
    const snapshot = (previous: ResourceState<T> | undefined): Snapshot<T> => previous?.key === key ? previous : cached() ?? {};
    const deliver = (next: SetStateAction<ResourceState<T> | undefined>) => {
      if (cache) startTransition(() => setValue(next));
      else setValue(next);
    };
    const publish = (data: T) => {
      if (signal.aborted) return;
      deliver(previous => {
        const { updatedAt } = snapshot(previous);
        return keepComplete && updatedAt ? previous : { key, request, loading: true, data, updatedAt };
      });
    };
    const refresh = async () => {
      if (loading || signal.aborted) return;
      loading = true;
      setValue(previous => {
        const { data, updatedAt } = snapshot(previous);
        return { key, request, loading: true, data, updatedAt };
      });
      try {
        const data = await loader.current(publish, signal);
        if (signal.aborted) return;
        const updatedAt = new Date().toISOString();
        if (cache) {
          cache.delete(key);
          cache.set(key, { data, updatedAt });
          if (cache.size > 32) {
            const oldest = cache.keys().next();
            if (!oldest.done) cache.delete(oldest.value);
          }
        }
        deliver({ key, request, loading: false, data, updatedAt });
      }
      catch (error) {
        if (signal.aborted) return;
        const denied = error instanceof ApiError && [401, 403, 404].includes(error.status);
        if (denied) cache?.clear();
        setValue(previous => {
          const { data, updatedAt } = denied ? {} : snapshot(previous);
          return { key, request, loading: false, data, updatedAt, error: errorMessage(error), denied };
        });
      } finally {
        loading = false;
        if (!signal.aborted && refreshInterval && !document.hidden) timer = setTimeout(updateIfVisible, refreshInterval);
      }
    };
    const updateIfVisible = () => {
      clearTimeout(timer);
      if (!document.hidden) void refresh();
    };
    if (refreshInterval) document.addEventListener('visibilitychange', updateIfVisible);
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
      if (refreshInterval) document.removeEventListener('visibilitychange', updateIfVisible);
    };
  }, [key, request, enabled, refreshInterval, keepComplete, cache]);
  const current = value?.key === key ? value : undefined;
  const snapshot = current ?? (cache?.get(key) as Snapshot<T> | undefined);
  return {
    data: snapshot?.data,
    updatedAt: snapshot?.updatedAt,
    loading: enabled && (current?.request !== request || current.loading),
    error: current?.error,
    denied: current?.denied,
    reload,
  };
}
