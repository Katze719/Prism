import { useEffect, useRef, useState } from 'react';
import { ApiError } from './api.ts';
import { errorMessage } from './ui.tsx';

export function useResource<T>(key: string, load: (publish: (data: T) => void, signal: AbortSignal) => Promise<T>, enabled = true, refreshInterval = 0) {
  const [value, setValue] = useState<{ key: string; data?: T; error?: string; denied?: boolean }>({ key });
  const [version, setVersion] = useState(0);
  const loader = useRef(load);
  loader.current = load;
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    let loading = false;
    let timer: ReturnType<typeof setTimeout>;
    const publish = (data: T) => { if (!signal.aborted) setValue({ key, data }); };
    const refresh = async () => {
      if (loading) return;
      loading = true;
      try { publish(await loader.current(publish, signal)); }
      catch (error) {
        const denied = error instanceof ApiError && [401, 403, 404].includes(error.status);
        if (!signal.aborted) setValue(previous => ({ key, data: previous.key === key && !denied ? previous.data : undefined, error: errorMessage(error), denied }));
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
  }, [key, version, enabled, refreshInterval]);
  return {
    data: value.key === key ? value.data : undefined,
    error: value.key === key ? value.error : undefined,
    denied: value.key === key && value.denied,
    reload: () => setVersion(n => n + 1),
  };
}
