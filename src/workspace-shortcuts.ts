import type { Viewer } from './model.ts';

export const defaultShortcuts = { search: 'Mod+K', refresh: 'F5', back: 'Alt+ArrowLeft', forward: 'Alt+ArrowRight', larger: 'Mod++', smaller: 'Mod+-' };
export type Shortcuts = typeof defaultShortcuts;
export const shortcutLabels: Record<keyof Shortcuts, string> = {
  search: 'Open search', refresh: 'Refresh the workspace', back: 'Previous view', forward: 'Next view',
  larger: 'Increase table text', smaller: 'Decrease table text',
};

export function preferenceKey(viewer: Viewer, section: string) {
  return `prism:workspace:${encodeURIComponent(viewer.gitlabUrl ?? 'demo')}:${viewer.user?.id ?? 0}:${section}`;
}

export function shortcutChord(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>) {
  const { key } = event;
  if (['Control', 'Meta', 'Shift', 'Alt', 'Dead', 'Unidentified'].includes(key)) return '';
  const parts = [];
  if (event.ctrlKey || event.metaKey) parts.push('Mod');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey && key !== '+') parts.push('Shift');
  parts.push(key.length === 1 ? key === '=' && (event.ctrlKey || event.metaKey) ? '+' : key.toUpperCase() : key);
  return parts.join('+');
}

export function tableScale(viewer: Viewer, change = 0) {
  const key = preferenceKey(viewer, 'table-text');
  let current = 100;
  try {
    const next = Number(localStorage.getItem(key) ?? 100);
    if (Number.isFinite(next)) current = Math.min(150, Math.max(85, next + change));
    if (change) localStorage.setItem(key, String(current));
  } catch { /* The default is available without storage. */ }
  document.documentElement.style.setProperty('--workspace-table-scale', String(current / 100));
}
