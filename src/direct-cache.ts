import { invoke } from '@tauri-apps/api/core';

export type CacheKind = 'workspace' | 'search' | 'activity';
type Manifest = { format: 'parts-v1'; version: string; parts: number; metadata: Record<string, unknown> };
type Part = { version: string; rows: unknown[] };
const pageSize = 128;
const maxParts = 1024;
const field = (kind: CacheKind) => kind === 'workspace' ? 'issues' : 'items';

export interface DirectCache {
  read<T>(kind: CacheKind, id: number): Promise<T | undefined>;
  write(kind: CacheKind, id: number, value: unknown): Promise<void>;
  remove(kind: CacheKind, id: number): Promise<void>;
}

export function directCache(generation: number, transport = invoke): DirectCache {
  const request = <T>(kind: CacheKind, id: number, data: { action: string; value?: unknown }, part?: number) =>
    transport<T>('prism_direct_cache', { generation, kind, id, part, request: data }).catch(() => undefined);
  return {
    async read<T>(kind: CacheKind, id: number) {
      const data = await request<Manifest | T | null>(kind, id, { action: 'read' });
      if ((data as Manifest | undefined)?.format !== 'parts-v1') return data as T ?? undefined;
      const { version, parts, metadata } = data as Manifest;
      if (!Number.isInteger(parts) || parts < 0 || parts > maxParts) return undefined;
      const rows: unknown[] = [];
      for (let part = 0; part < parts; part++) {
        const value = await request<Part | null>(kind, id, { action: 'read' }, part);
        if (!value || value.version !== version || !Array.isArray(value.rows)) return undefined;
        rows.push(...value.rows);
      }
      return { ...metadata, [field(kind)]: rows } as T;
    },
    async write(kind, id, value) {
      if (!value || typeof value !== 'object') return;
      if (kind === 'activity') {
        // Keep the events and their cursors in one atomic encrypted entry.
        if (!await request<boolean>(kind, id, { action: 'write', value })) throw new Error('Prism could not save the local Activity Inbox.');
        return;
      }
      const { [field(kind)]: rows, ...metadata } = value as Record<string, unknown>;
      if (!Array.isArray(rows)) return;
      const parts = Math.ceil(rows.length / pageSize);
      if (parts > maxParts) return;
      const version = crypto.getRandomValues(new Uint32Array(4)).join('-');
      for (let part = 0; part < parts; part++) {
        const written = await request<boolean>(kind, id, { action: 'write', value: { version, rows: rows.slice(part * pageSize, (part + 1) * pageSize) } }, part);
        if (!written) return;
      }
      // Publish the manifest last. Readers reject missing parts or parts from a different write.
      await request(kind, id, { action: 'write', value: { format: 'parts-v1', version, parts, metadata } satisfies Manifest });
    },
    async remove(kind, id) {
      await request(kind, id, { action: 'remove' });
    },
  };
}
