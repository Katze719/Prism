import { Keyboard } from 'lucide-react';
import { useState } from 'react';
import type { Viewer } from './model.ts';
import { Notice } from './ui.tsx';
import { defaultShortcuts, preferenceKey, shortcutChord, shortcutLabels, tableScale } from './workspace-shortcuts.ts';
import type { Shortcuts } from './workspace-shortcuts.ts';

export function ShortcutSettings({ viewer }: { viewer: Viewer }) {
  const key = preferenceKey(viewer, 'shortcuts');
  const [values, setValues] = useState<Shortcuts>(() => {
    try { return { ...defaultShortcuts, ...JSON.parse(localStorage.getItem(key) ?? '{}') }; }
    catch { return defaultShortcuts; }
  });
  const [recording, setRecording] = useState<keyof Shortcuts>();
  const [error, setError] = useState('');
  const save = (next: Shortcuts) => {
    try { localStorage.setItem(key, JSON.stringify(next)); setValues(next); setError(''); }
    catch { setError('Prism could not save your shortcuts.'); }
  };
  return <section><h3><Keyboard size={17} /> Keyboard shortcuts</h3>
    {error && <Notice error>{error}</Notice>}
    <div className="workspace-shortcuts">{(Object.keys(shortcutLabels) as (keyof Shortcuts)[]).map(action => <div key={action}>
      <span>{shortcutLabels[action]}</span>
      <button className="button" type="button" onClick={() => { setRecording(action); setError(''); }}
        aria-label={`Change shortcut for ${shortcutLabels[action]}`} onBlur={() => setRecording(undefined)} onKeyDown={event => {
          if (recording !== action) return;
          event.stopPropagation(); event.preventDefault();
          if (event.key === 'Escape') { setRecording(undefined); return; }
          const chord = shortcutChord(event);
          if (chord) {
            if (Object.entries(values).some(([key, value]) => key !== action && value === chord)) {
              setError('That shortcut is already assigned. Press another combination.');
              return;
            }
            if (!chord.includes('+') && !/^F\d+$/.test(chord)) {
              setError('Use a modifier key or a function key.');
              return;
            }
            save({ ...values, [action]: chord }); setRecording(undefined);
          }
        }}>{recording === action ? 'Press shortcut…' : values[action] || 'Unassigned'}</button>
      <button className="text-link" type="button" disabled={!values[action]} aria-label={`Clear shortcut for ${shortcutLabels[action]}`}
        onClick={() => save({ ...values, [action]: '' })}>Clear</button>
    </div>)}</div>
    <div className="workspace-inline">
      <button className="button" type="button" onClick={() => save(defaultShortcuts)}>Restore defaults</button>
      <button className="button" type="button" onClick={() => { localStorage.removeItem(preferenceKey(viewer, 'table-text')); tableScale(viewer); }}>Reset table text</button>
    </div>
  </section>;
}
