import { useEffect, useRef, useState } from 'react';

export function usePreference<T>(key: string, initial: T) {
  const [value, update] = useState<T>(() => {
    try { return JSON.parse(localStorage.getItem(key) ?? 'null') as T ?? initial; }
    catch { return initial; }
  });
  const set = (next: T) => {
    try { localStorage.setItem(key, JSON.stringify(next)); }
    catch { /* Keep the current session usable if browser storage is full. */ }
    update(next);
  };
  return [value, set] as const;
}

export function useMarkReadyOnReview(preference: string) {
  return usePreference(preference + ':mark-ready-on-review', false);
}

export function useRefreshShortcut(refresh: () => void) {
  const callback = useRef(refresh);
  callback.current = refresh;
  useEffect(() => {
    const listener = (event: Event) => { event.preventDefault(); callback.current(); };
    window.addEventListener('prism-workspace-refresh', listener);
    return () => window.removeEventListener('prism-workspace-refresh', listener);
  }, []);
}
