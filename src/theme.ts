import { useSyncExternalStore } from 'react';
import type { ThemeColors } from './theme-colors.ts';
import { colorScheme, themeColorKeys, themeVariables } from './theme-colors.ts';
import { themePresets } from './theme-presets.ts';
import type { PresetThemeId } from './theme-presets.ts';

type BuiltInTheme = 'system' | 'light' | 'dark' | PresetThemeId;
export type CustomThemeId = `custom-${string}`;
type ThemePreference = BuiltInTheme | CustomThemeId;
export type CustomTheme = { id: CustomThemeId; name: string; colors: ThemeColors };
type ThemeSettings = { selected: ThemePreference; themes: CustomTheme[] };

const storageKey = 'prism-theme';
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
const listeners = new Set<() => void>();
const isCustomId = (value: unknown): value is CustomThemeId => typeof value === 'string' && /^custom-[a-z0-9-]+$/.test(value);
const isBuiltIn = (value: unknown): value is BuiltInTheme =>
  value === 'system' || value === 'light' || value === 'dark' || themePresets.some(preset => preset.id === value);
const isHex = (value: unknown) => typeof value === 'string' && /^#[\da-f]{6}$/i.test(value);

function isCustomTheme(value: unknown): value is CustomTheme {
  if (typeof value !== 'object' || value === null) return false;
  const { id, name, colors } = value as Partial<CustomTheme>;
  return isCustomId(id) && typeof name === 'string' && Boolean(name.trim()) && name.length <= 40 &&
    Boolean(colors && themeColorKeys.every(key => isHex(colors[key])));
}

function storedSettings(): ThemeSettings {
  try {
    const value = localStorage.getItem(storageKey);
    if (isBuiltIn(value)) return { selected: value, themes: [] };
    if (value) {
      const stored = JSON.parse(value) as Partial<ThemeSettings> | null;
      const themes = Array.isArray(stored?.themes) ? stored.themes.filter(isCustomTheme) : [];
      const selected = stored?.selected;
      if (isBuiltIn(selected)) return { selected, themes };
      return { selected: themes.find(theme => theme.id === selected)?.id ?? 'system', themes };
    }
  } catch { /* Use the system theme when storage is unavailable. */ }
  return { selected: 'system', themes: [] };
}

let settings = storedSettings();
let preview: ThemeColors | undefined;
let applied: string[] = [];

function applyTheme() {
  const root = document.documentElement;
  const { selected, themes } = settings;
  const colors = preview ?? themePresets.find(preset => preset.id === selected)?.colors ??
    themes.find(theme => theme.id === selected)?.colors;
  const scheme = selected === 'light' || selected === 'dark' ? selected : systemDark.matches ? 'dark' : 'light';
  root.dataset.theme = colors ? colorScheme(colors) : scheme;
  if (colors) {
    const variables = themeVariables(colors);
    for (const [key, value] of Object.entries(variables)) root.style.setProperty(key, value);
    applied = Object.keys(variables);
  } else {
    for (const key of applied) root.style.removeProperty(key);
    applied = [];
  }
}

function updateSettings(value: ThemeSettings) {
  settings = value;
  applyTheme();
  for (const notify of listeners) notify();
}

function saveSettings(value: ThemeSettings) {
  updateSettings(value);
  try {
    if (value.themes.length) localStorage.setItem(storageKey, JSON.stringify(value));
    else if (value.selected === 'system') localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, value.selected);
  } catch { /* Keep the changes for this session. */ }
}

export function initializeTheme() {
  applyTheme();
  systemDark.addEventListener('change', applyTheme);
  window.addEventListener('storage', event => {
    if (event.key === storageKey || event.key === null) updateSettings(storedSettings());
  });
}

export function setThemePreference(value: ThemePreference) {
  saveSettings({ ...settings, selected: value });
}

export function previewTheme(colors?: ThemeColors) {
  preview = colors;
  applyTheme();
}

export function saveCustomTheme(name: string, colors: ThemeColors, id?: CustomThemeId) {
  const theme: CustomTheme = { id: id ?? `custom-${crypto.getRandomValues(new Uint32Array(2)).join('-')}`, name, colors };
  const themes = settings.themes.some(item => item.id === theme.id) ?
    settings.themes.map(item => item.id === theme.id ? theme : item) : [...settings.themes, theme];
  saveSettings({ selected: theme.id, themes });
}

export function deleteCustomTheme(id: CustomThemeId) {
  saveSettings({
    selected: settings.selected === id ? 'system' : settings.selected,
    themes: settings.themes.filter(theme => theme.id !== id),
  });
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

export function useThemeSettings() {
  return useSyncExternalStore(subscribe, () => settings);
}
