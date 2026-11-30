import { invoke } from '@tauri-apps/api/core';

export interface DirectCache {
  read<T>(kind: 'workspace' | 'search', id: number): Promise<T | undefined>;
  write(kind: 'workspace' | 'search', id: number, value: unknown): Promise<void>;
  remove(kind: 'workspace' | 'search', id: number): Promise<void>;
}

export function directCache(generation: number): DirectCache {
  return {
    async read<T>(kind: 'workspace' | 'search', id: number) {
      return await invoke<T | null>('prism_direct_cache', { generation, kind, id, request: { action: 'read' } })
        .catch(() => null) ?? undefined;
    },
    async write(kind, id, value) {
      await invoke('prism_direct_cache', { generation, kind, id, request: { action: 'write', value } }).catch(() => undefined);
    },
    async remove(kind, id) {
      await invoke('prism_direct_cache', { generation, kind, id, request: { action: 'remove' } }).catch(() => undefined);
    },
  };
}
