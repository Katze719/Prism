import { useLayoutEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { deleteCustomTheme, previewTheme, saveCustomTheme } from './theme.ts';
import type { CustomTheme } from './theme.ts';
import { readThemeColors } from './theme-colors.ts';
import type { ThemeColor, ThemeColors } from './theme-colors.ts';
import { Brand } from './ui.tsx';

const themeColorGroups = [
  { label: 'Interface', className: 'theme-colors', fields: ['background', 'surface', 'text', 'accent'] },
  { label: 'Prism logo', className: 'theme-colors theme-logo-colors', fields: ['logoLeft', 'logoTop', 'logoRight'] },
] as const;

const colorLabels: Record<ThemeColor, string> = {
  background: 'Background', surface: 'Panels', text: 'Text', accent: 'Accent',
  logoLeft: 'Left facet', logoTop: 'Top facet', logoRight: 'Lower facet',
};

export function ThemeEditor({ theme, close }: { theme?: CustomTheme; close: () => void }) {
  const [name, setName] = useState(theme?.name ?? '');
  const [colors, setColors] = useState<ThemeColors>(() => theme?.colors ?? readThemeColors());
  useLayoutEffect(() => {
    previewTheme(colors);
  }, [colors]);
  useLayoutEffect(() => () => previewTheme(), []);

  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const title = name.trim();
    if (!title) return;
    saveCustomTheme(title, colors, theme?.id);
    close();
  };

  return <form className="modal-body theme-editor" onSubmit={save}>
    <label>Theme name<input value={name} onChange={event => setName(event.target.value)} required maxLength={40} autoFocus /></label>
    <div className="theme-preview" aria-label="Theme preview">
      <Brand />
      <span className="button primary">Accent preview</span>
    </div>
    {themeColorGroups.map(group => <fieldset className={group.className} key={group.label}>
      <legend>{group.label}</legend>
      {group.fields.map(field => <label className="theme-color" key={field}>
        <input type="color" value={colors[field]} aria-label={colorLabels[field]}
          onInput={event => {
            const value = event.currentTarget.value;
            setColors(previous => ({ ...previous, [field]: value }));
          }} />
        <span>{colorLabels[field]}<code>{colors[field]}</code></span>
      </label>)}
    </fieldset>)}
    <div className="form-actions">
      {theme && <button className="text-link theme-remove" type="button" onClick={() => {
        deleteCustomTheme(theme.id);
        close();
      }}>Delete theme</button>}
      <button className="button" type="button" onClick={close}>Cancel</button>
      <button className="button primary" disabled={!name.trim()}>Save theme</button>
    </div>
  </form>;
}
