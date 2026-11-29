import { useSyncExternalStore } from 'react';

type ThemePreference = 'system' | 'light' | 'dark';

const storageKey = 'prism-theme';
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
const listeners = new Set<() => void>();

function storedTheme(): ThemePreference {
  try {
    const value = localStorage.getItem(storageKey);
    if (value === 'light' || value === 'dark') return value;
  } catch { /* Use the system theme when storage is unavailable. */ }
  return 'system';
}

let selected = storedTheme();

function applyTheme() {
  document.documentElement.dataset.theme = selected === 'system' ? (systemDark.matches ? 'dark' : 'light') : selected;
}

function updateTheme(value: ThemePreference) {
  selected = value;
  applyTheme();
  for (const notify of listeners) notify();
}

export function initializeTheme() {
  applyTheme();
  systemDark.addEventListener('change', applyTheme);
  window.addEventListener('storage', event => {
    if (event.key === storageKey || event.key === null) updateTheme(storedTheme());
  });
}

export function setThemePreference(value: ThemePreference) {
  updateTheme(value);
  try {
    if (value === 'system') localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, value);
  } catch { /* Keep the changes for this session. */ }
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

export function useThemeSettings() {
  return useSyncExternalStore(subscribe, () => selected);
}
