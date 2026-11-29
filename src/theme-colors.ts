export const themeColorProperties = {
  background: '--bg',
  surface: '--panel',
  text: '--text',
  accent: '--primary',
  logoLeft: '--logo-left',
  logoTop: '--logo-top',
  logoRight: '--logo-right',
} as const;

export type ThemeColor = keyof typeof themeColorProperties;
export type ThemeColors = Record<ThemeColor, string>;
export type ColorScheme = 'light' | 'dark';

export const themeColorKeys = Object.keys(themeColorProperties) as ThemeColor[];

export function readThemeColors(): ThemeColors {
  const style = getComputedStyle(document.documentElement);
  return Object.fromEntries(themeColorKeys.map(key => [key, style.getPropertyValue(themeColorProperties[key]).trim()])) as ThemeColors;
}

const channels = (color: string) => [1, 3, 5].map(start => Number.parseInt(color.slice(start, start + 2), 16));

function mix(from: string, to: string, amount: number) {
  const target = channels(to);
  return '#' + channels(from)
    .map((channel, index) => Math.round(channel + (target[index] - channel) * amount).toString(16).padStart(2, '0')).join('');
}

function luminance(color: string) {
  const [red, green, blue] = channels(color).map(channel => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return red * 0.2126 + green * 0.7152 + blue * 0.0722;
}

function contrast(a: string, b: string) {
  const values = [luminance(a), luminance(b)];
  return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05);
}

const contrastingText = (background: string) => contrast(background, '#000000') >= contrast(background, '#ffffff') ? '#000000' : '#ffffff';

export function colorScheme(colors: ThemeColors): ColorScheme {
  return contrastingText(colors.background) === '#000000' ? 'light' : 'dark';
}

export function themeVariables(colors: ThemeColors): Record<string, string> {
  const { background, surface, text, accent, logoLeft, logoTop, logoRight } = colors;
  const onAccent = contrastingText(accent);
  const onSurface = contrastingText(surface);
  const adjustedAccent = contrast(accent, surface) >= 4.5 ? accent : mix(accent, onSurface, 0.58);
  const accentText = contrast(adjustedAccent, surface) >= 4.5 ? adjustedAccent : onSurface;
  return {
    '--bg': background,
    '--sidebar': mix(background, surface, 0.5),
    '--panel': surface,
    '--panel-hover': mix(surface, text, 0.055),
    '--panel-raised': surface,
    '--topbar': background + 'eb',
    '--control': mix(surface, background, 0.35),
    '--inset': mix(surface, background, 0.75),
    '--button': mix(surface, text, 0.07),
    '--button-hover': mix(surface, text, 0.12),
    '--neutral-bg': mix(surface, text, 0.1),
    '--border': mix(surface, text, 0.16),
    '--border-control': mix(surface, text, 0.25),
    '--border-strong': mix(surface, text, 0.36),
    '--text': text,
    '--muted': mix(text, surface, 0.22),
    '--dim': mix(text, surface, 0.32),
    '--accent': accentText,
    '--accent-hover': mix(accentText, text, 0.2),
    '--accent-bg': mix(surface, accent, 0.14),
    '--accent-bg-hover': mix(surface, accent, 0.21),
    '--accent-border': mix(surface, accent, 0.64),
    '--primary': accent,
    '--primary-hover': mix(accent, onAccent, 0.1),
    '--primary-border': mix(accent, onAccent, 0.1),
    '--on-primary': onAccent,
    '--progress-start': accent,
    '--progress-end': mix(accent, onAccent, 0.26),
    '--chart-open': accent,
    '--logo-left': logoLeft,
    '--logo-top': logoTop,
    '--logo-right': logoRight,
    '--logo-glow': logoLeft + '50',
  };
}
