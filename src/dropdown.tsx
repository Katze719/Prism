import { Check, ChevronDown, Search, X } from 'lucide-react';
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { normalizeSearchText } from './search.ts';

type Value = string | number;
type DropdownOption<T extends Value> = { value: T; label: string; detail?: string; icon?: ReactNode };
type MatchMode = { any: boolean; onChange: (any: boolean) => void };
type Menu = { container: HTMLElement; style: CSSProperties };
const renderRows = 24;

function positionMenu(trigger: HTMLElement, container: HTMLElement): Menu | null {
  const rect = trigger.getBoundingClientRect();
  const bounds = container === document.body ? null : container.getBoundingClientRect();
  const viewportWidth = document.documentElement.clientWidth;
  const viewportHeight = window.innerHeight;
  const top = Math.max(8, bounds?.top ?? 0);
  const bottom = Math.min(viewportHeight - 8, bounds?.bottom ?? viewportHeight);
  if (rect.bottom <= top || rect.top >= bottom || rect.right <= 0 || rect.left >= viewportWidth) return null;
  const left = bounds ? Math.max(8, bounds.left + 8) : 8;
  const right = bounds ? Math.min(viewportWidth - 8, bounds.right - 8) : viewportWidth - 8;

  const gap = 5;
  const below = viewportHeight - rect.bottom - gap - 8;
  const above = rect.top - gap - 8;
  const opensUp = below < 240 && above > below;
  const width = Math.min(right - left, Math.max(230, rect.width));
  return { container, style: {
    width, left: Math.max(left, Math.min(rect.left, right - width)),
    maxHeight: Math.min(320, opensUp ? above : below),
    ...(opensUp ? { bottom: viewportHeight - rect.top + gap } : { top: rect.bottom + gap }),
  } };
}

export function Dropdown<T extends Value>({ label, value, options, onChange, name, caption, icon, className, disabled,
  selectedValues, placeholder = 'Select…', onReselect, match, onClear }: {
  label: string; value: T | undefined; options: readonly DropdownOption<T>[];
  onChange: (value: T) => void; name?: string; caption?: string; icon?: ReactNode; className?: string; disabled?: boolean;
  selectedValues?: readonly T[]; placeholder?: string; onReselect?: () => void; match?: MatchMode; onClear?: () => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const popup = useRef<HTMLUListElement>(null);
  const footer = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [active, setActive] = useState(0);
  const [scrollRow, setScrollRow] = useState(0);
  const visible = useMemo(() => {
    const term = normalizeSearchText(query.trim());
    if (!term) return options;
    const words = term.split(/\s+/);
    return options.filter(option => {
      const text = normalizeSearchText(option.label + (option.detail ? ' ' + option.detail : ''));
      return words.every(word => text.includes(word));
    });
  }, [options, query]);
  const rowHeight = options.some(option => option.detail) ? 50 : 36;
  const virtual = visible.length > 100;
  const first = virtual ? Math.min(Math.max(0, scrollRow - 6), visible.length - renderRows) : 0;
  const end = virtual ? Math.min(visible.length, first + renderRows) : visible.length;
  const selected = options.findIndex(option => option.value === (selectedValues?.[0] ?? value));
  const selectedOption = options[selected];
  const highlighted = Math.min(active, visible.length - 1);
  const container = menu?.container;
  const showActions = Boolean(match || onClear && selectedValues?.length);
  const unavailable = disabled || (!options.length && !selectedValues?.length);
  const open = (index: number) => {
    const button = trigger.current;
    if (!button || button.matches(':disabled')) return;
    button.focus({ preventScroll: true });
    setActive(index < 0 ? 0 : index);
    setScrollRow(Math.max(0, index));
    setMenu(positionMenu(button, button.closest('dialog') ?? document.body));
  };
  const close = () => {
    setMenu(null);
    setQuery('');
  };
  const filter = (text: string) => {
    setQuery(text);
    setActive(0);
    setScrollRow(0);
    if (popup.current) popup.current.scrollTop = 0;
  };
  const choose = (index: number) => {
    const option = visible[index];
    if (!option) return;
    if (selectedValues || option.value !== value) onChange(option.value);
    else onReselect?.();
    if (!selectedValues) {
      close();
      trigger.current?.focus({ preventScroll: true });
    }
  };

  useLayoutEffect(() => {
    if (container) search.current?.focus({ preventScroll: true });
  }, [container]);

  useLayoutEffect(() => {
    const button = trigger.current;
    if (!container || !button) return;
    const reposition = (event?: Event) => {
      if (event?.target === popup.current) return;
      const next = positionMenu(button, container);
      if (next) setMenu(next);
      else close();
    };
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!(button.closest('label') ?? button).contains(target) && !panel.current?.contains(target)) close();
    };
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    window.addEventListener('blur', close);
    document.addEventListener('pointerdown', outside, true);
    return () => {
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
      window.removeEventListener('blur', close);
      document.removeEventListener('pointerdown', outside, true);
    };
  }, [container]);

  useLayoutEffect(() => {
    const list = popup.current;
    if (!list || highlighted < 0) return;
    const option = virtual ? undefined : list.children[highlighted] as HTMLElement | undefined;
    const top = virtual ? highlighted * rowHeight : option?.offsetTop;
    if (top === undefined) return;
    const bottom = top + (option?.offsetHeight ?? rowHeight);
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
    if (virtual) setScrollRow(Math.floor(list.scrollTop / rowHeight));
  }, [container, highlighted, virtual, rowHeight]);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement | HTMLInputElement>) => {
    const { key } = event;
    if (event.nativeEvent.isComposing) return;
    if (key === 'Tab') {
      if (event.currentTarget === search.current && (!showActions || event.shiftKey)) {
        trigger.current?.focus({ preventScroll: true });
        close();
      }
      return;
    }
    if (key === 'Escape') {
      if (menu) { event.preventDefault(); event.stopPropagation(); close(); trigger.current?.focus({ preventScroll: true }); }
      return;
    }
    if (key === 'Enter' || key === ' ' && event.currentTarget === trigger.current) {
      event.preventDefault();
      if (menu) choose(highlighted); else open(selected);
      return;
    }
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      event.preventDefault();
      const last = Math.max(0, visible.length - 1);
      const next = !menu ? (selected < 0 && key === 'ArrowUp' ? last : selected) :
        Math.max(0, Math.min(last, highlighted + (key === 'ArrowDown' ? 1 : -1)));
      if (menu) setActive(next); else open(next);
      return;
    }
    if (!menu && event.currentTarget === trigger.current && key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      open(0);
      setQuery(key);
    }
  };

  const text = selectedValues?.length && (selectedValues.length > 1 || !selectedOption) ?
    selectedValues.length + ' selected' : selectedOption?.label ?? placeholder;
  const descendant = highlighted >= first && highlighted < end ? id + '-' + highlighted : undefined;
  return <>
    <button ref={trigger} type="button" role="combobox" className={`dropdown-trigger${className ? ' ' + className : ''}`}
      aria-label={label} aria-haspopup="listbox" aria-expanded={Boolean(menu)} aria-controls={menu ? id : undefined}
      disabled={unavailable} onClick={() => menu ? close() : open(selected)}
      onBlur={event => { if (event.relatedTarget && !panel.current?.contains(event.relatedTarget as Node)) close(); }} onKeyDown={onKeyDown}>
      {icon ?? selectedOption?.icon}
      {caption && <span className="dropdown-caption">{caption}</span>}
      <span className="dropdown-value" title={text}>{text}
        {selectedOption?.detail && !selectedValues && <small className="dropdown-detail">{selectedOption.detail}</small>}
      </span>
      <ChevronDown className="dropdown-chevron" size={15} aria-hidden="true" />
    </button>
    {name && <input type="hidden" name={name} value={value ?? ''} disabled={unavailable} />}
    {menu && createPortal(
      <div ref={panel} className="dropdown-menu" style={menu.style} onBlur={event => {
        if (event.relatedTarget && event.relatedTarget !== trigger.current && !event.currentTarget.contains(event.relatedTarget as Node)) close();
      }} onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          close();
          trigger.current?.focus({ preventScroll: true });
          return;
        }
        const button = event.target;
        if (!(button instanceof HTMLButtonElement) || !footer.current?.contains(button)) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          if (!event.repeat) button.click();
        }
        if (event.key === 'Tab' && !event.shiftKey &&
          [...footer.current.querySelectorAll('button:not(:disabled)')].at(-1) === button) {
          trigger.current?.focus({ preventScroll: true });
          close();
        }
      }}>
      <div className="dropdown-search-field">
        <Search size={16} aria-hidden="true" />
        <input ref={search} type="search" className="dropdown-search" role="combobox" placeholder="Search options…"
          aria-label={`Search ${label.toLowerCase()}`} aria-expanded="true" aria-controls={id} aria-autocomplete="list"
          aria-activedescendant={descendant} autoComplete="off" spellCheck={false}
          value={query} onKeyDown={onKeyDown} onChange={event => filter(event.target.value)} />
        {query && <button className="dropdown-clear" type="button" aria-label="Clear search" tabIndex={-1}
          onMouseDown={event => event.preventDefault()} onClick={() => { filter(''); search.current?.focus({ preventScroll: true }); }}>
          <X size={14} aria-hidden="true" />
        </button>}
      </div>
      {visible.length === 0 && <p className="dropdown-empty" role="status">No matching options</p>}
      <ul ref={popup} id={id} role="listbox" aria-multiselectable={selectedValues ? true : undefined} aria-label={label} className="dropdown-options"
        onScroll={virtual ? event => setScrollRow(Math.floor(event.currentTarget.scrollTop / rowHeight)) : undefined}>
        {first > 0 && <li role="presentation" aria-hidden="true" style={{ height: first * rowHeight }} />}
        {visible.slice(first, end).map((option, relative) => {
          const index = first + relative;
          const checked = selectedValues ? selectedValues.includes(option.value) : option.value === value;
          return <li id={`${id}-${index}`} key={option.value} role="option"
            aria-selected={checked} aria-posinset={index + 1} aria-setsize={visible.length}
            className={virtual ? 'dropdown-virtual-row' : undefined} style={virtual ? { height: rowHeight } : undefined} title={virtual ? option.label : undefined}
            data-active={index === highlighted}
            onPointerMove={event => { if (event.pointerType !== 'touch') setActive(index); }}
            onMouseDown={event => event.preventDefault()} onClick={() => choose(index)}>
            {option.icon}
            <span className="dropdown-option-text">{option.label}
              {option.detail && <small className="dropdown-detail">{option.detail}</small>}
            </span>
            {selectedValues ? <span className="dropdown-check" aria-hidden="true">{checked && <Check size={12} />}</span> :
              checked && <Check className="dropdown-selected-icon" size={15} aria-hidden="true" />}
          </li>;
        })}
        {end < visible.length && <li role="presentation" aria-hidden="true" style={{ height: (visible.length - end) * rowHeight }} />}
      </ul>
      {showActions && <div className="dropdown-footer" ref={footer}>
        {match && <div className="dropdown-match" role="group" aria-label={label + ' match mode'}>
          <button type="button" aria-pressed={!match.any} title="Match every selected option" onClick={() => match.onChange(false)}>AND</button>
          <button type="button" aria-pressed={match.any} title="Match at least one selected option" onClick={() => match.onChange(true)}>OR</button>
        </div>}
        {onClear && Boolean(selectedValues?.length) && <button className="dropdown-reset" type="button" onClick={() => {
          search.current?.focus({ preventScroll: true });
          onClear();
        }}>Clear selection</button>}
      </div>}
      </div>, menu.container)}
  </>;
}

export function FilterDropdown<T extends Value>({ label, placeholder, options, selected, onChange, match }: {
  label: string; placeholder: string; options: readonly DropdownOption<T>[]; selected: readonly T[];
  onChange: (values: T[]) => void; match?: MatchMode;
}) {
  return <Dropdown label={label} placeholder={placeholder} value={undefined} options={options} selectedValues={selected}
    caption={selected.length > 1 ? label : undefined}
    onChange={value => onChange(selected.includes(value) ? selected.filter(item => item !== value) : [...selected, value])}
    onClear={() => onChange([])} match={match} />;
}
