import { useEffect, useRef, useState } from 'react';
import { ApiError } from './api.ts';
import { errorMessage } from './ui.tsx';

export function useResource<T>(key: string, load: (publish: (data: T) => void) => Promise<T>, enabled = true) {
  const [value, setValue] = useState<{ key: string; data?: T; error?: string; denied?: boolean }>({ key });
  const [version, setVersion] = useState(0);
  const loader = useRef(load);
  loader.current = load;
  useEffect(() => {
    let active = true;
    const publish = (data: T) => { if (active) setValue({ key, data }); };
    if (enabled) loader.current(publish).then(publish).catch(error => {
      const denied = error instanceof ApiError && [401, 403, 404].includes(error.status);
      if (active) setValue(previous => ({ key, data: previous.key === key && !denied ? previous.data : undefined, error: errorMessage(error), denied }));
    });
    return () => { active = false; };
  }, [key, version, enabled]);
  return {
    data: value.key === key ? value.data : undefined,
    error: value.key === key ? value.error : undefined,
    denied: value.key === key && value.denied,
    reload: () => setVersion(n => n + 1),
  };
}
