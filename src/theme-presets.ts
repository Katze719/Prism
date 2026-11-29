import type { ThemeColors } from './theme-colors.ts';

export const themePresets = [
  {
    id: 'preset-forest', name: 'Forest',
    colors: {
      background: '#101c16', surface: '#192b21', text: '#ecf7ef', accent: '#7bdd9b',
      logoLeft: '#75db95', logoTop: '#b6f1be', logoRight: '#289967',
    },
  },
  {
    id: 'preset-ocean', name: 'Ocean',
    colors: {
      background: '#0b1624', surface: '#13293d', text: '#ecf7ff', accent: '#66d5ef',
      logoLeft: '#63c8ef', logoTop: '#bfedff', logoRight: '#397ad0',
    },
  },
  {
    id: 'preset-ember', name: 'Ember',
    colors: {
      background: '#211419', surface: '#33212a', text: '#fff1e9', accent: '#ffac73',
      logoLeft: '#f78472', logoTop: '#ffd29b', logoRight: '#bd5264',
    },
  },
  {
    id: 'preset-lavender', name: 'Lavender',
    colors: {
      background: '#f5f0fb', surface: '#fefbff', text: '#2c2041', accent: '#7850bb',
      logoLeft: '#a084f2', logoTop: '#d7bbff', logoRight: '#6852ba',
    },
  },
] as const satisfies ReadonlyArray<{ id: `preset-${string}`; name: string; colors: ThemeColors }>;

export type PresetThemeId = (typeof themePresets)[number]['id'];
