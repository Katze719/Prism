import { Check, ChevronDown } from 'lucide-react';
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { normalizeSearchText } from './search.ts';

type Value = string | number;
type DropdownOption<T extends Value> = { value: T; label: string };
type Menu = { container: HTMLElement; style: CSSProperties };
const rowHeight = 36;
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
  const opensUp = below < 200 && above > below;
  const width = Math.min(right - left, Math.max(180, rect.width));
  return { container, style: {
    width, left: Math.max(left, Math.min(rect.left, right - width)),
    maxHeight: Math.min(280, opensUp ? above : below),
    ...(opensUp ? { bottom: viewportHeight - rect.top + gap } : { top: rect.bottom + gap }),
  } };
}

export function Dropdown<T extends Value>({ label, value, options, onChange, name, caption, icon, className, disabled, searchable, selectedValues }: {
  label: string; value: T | undefined; options: readonly DropdownOption<T>[];
  onChange: (value: T) => void; name?: string; caption?: string; icon?: ReactNode; className?: string; disabled?: boolean; searchable?: boolean; selectedValues?: readonly T[];
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const popup = useRef<HTMLUListElement>(null);
  const typeahead = useRef({ text: '', at: 0 });
  const [menu, setMenu] = useState<Menu | null>(null);
  const [active, setActive] = useState(0);
  const [scrollRow, setScrollRow] = useState(0);
  const visible = useMemo(() => {
    const term = normalizeSearchText(query);
    return term ? options.filter(option => normalizeSearchText(option.label).includes(term)) : options;
  }, [options, query]);
  const virtual = visible.length > 100;
  const first = virtual ? Math.min(Math.max(0, scrollRow - 6), visible.length - renderRows) : 0;
  const end = virtual ? Math.min(visible.length, first + renderRows) : visible.length;
  const selected = options.findIndex(option => option.value === value);
  const highlighted = Math.min(active, visible.length - 1);
  const container = menu?.container;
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
    typeahead.current = { text: '', at: 0 };
  };
  const choose = (index: number) => {
    const option = visible[index];
    if (!option) return;
    if (selectedValues || option.value !== value) onChange(option.value);
    if (!selectedValues) {
      close();
      trigger.current?.focus({ preventScroll: true });
    }
  };

  useLayoutEffect(() => {
    if (container && searchable) search.current?.focus({ preventScroll: true });
  }, [container, searchable]);

  useLayoutEffect(() => {
    const button = trigger.current;
    if (!container || !button) return;
    const reposition = (event?: Event) => {
      if (event?.target === popup.current) return;
      setMenu(positionMenu(button, container));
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
  }, [container, highlighted, virtual]);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement | HTMLInputElement>) => {
    const { key } = event;
    if (event.nativeEvent.isComposing) return;
    if (key === 'Tab') {
      if (event.currentTarget === search.current) trigger.current?.focus({ preventScroll: true });
      close();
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
    if (key === 'ArrowDown' || key === 'ArrowUp' || !searchable && (key === 'Home' || key === 'End')) {
      event.preventDefault();
      const last = Math.max(0, visible.length - 1);
      const next = key === 'Home' ? 0 : key === 'End' ? last :
        !menu ? (selected < 0 && key === 'ArrowUp' ? last : selected) :
          Math.max(0, Math.min(last, highlighted + (key === 'ArrowDown' ? 1 : -1)));
      if (menu) setActive(next); else open(next);
      return;
    }
    if (searchable || key.length !== 1 || event.ctrlKey || event.altKey || event.metaKey) return;
    const now = performance.now();
    const char = key.toLocaleLowerCase();
    const previous = now - typeahead.current.at < 650 ? typeahead.current.text : '';
    const repeat = previous === char;
    const query = repeat ? char : previous + char;
    typeahead.current = { text: query, at: now };
    const start = menu ? highlighted : selected;
    for (let offset = previous && !repeat ? 0 : 1; offset <= options.length; offset++) {
      const index = (Math.max(-1, start) + offset + options.length) % options.length;
      if (!options[index].label.toLocaleLowerCase().startsWith(query)) continue;
      event.preventDefault();
      if (menu) setActive(index); else open(index);
      break;
    }
  };

  const text = selectedValues ? selectedValues.length ? selectedValues.length + ' selected' : 'Select…' : options[selected]?.label ?? 'Select…';
  const descendant = highlighted >= first && highlighted < end ? id + '-' + highlighted : undefined;
  return <>
    <button ref={trigger} type="button" role="combobox" className={`dropdown-trigger${className ? ' ' + className : ''}`}
      aria-label={label} aria-haspopup="listbox" aria-expanded={Boolean(menu)} aria-controls={menu ? id : undefined}
      aria-activedescendant={menu && !searchable ? descendant : undefined}
      disabled={disabled || !options.length} onClick={() => menu ? close() : open(selected)}
      onBlur={event => { if (event.relatedTarget && !panel.current?.contains(event.relatedTarget as Node)) close(); }} onKeyDown={onKeyDown}>
      {icon}
      {caption && <span className="dropdown-caption">{caption}</span>}
      <span className="dropdown-value" title={text}>{text}</span>
      <ChevronDown className="dropdown-chevron" size={15} aria-hidden="true" />
    </button>
    {name && <input type="hidden" name={name} value={value ?? ''} disabled={disabled || !options.length} />}
    {menu && createPortal(
      <div ref={panel} className="dropdown-menu" style={menu.style}>
      {searchable && <input ref={search} type="search" className="dropdown-search" role="combobox"
        aria-label={`Search ${label.toLowerCase()}`} aria-expanded="true" aria-controls={id} aria-activedescendant={descendant}
        value={query} onKeyDown={onKeyDown} onBlur={event => {
          if (event.relatedTarget && event.relatedTarget !== trigger.current && !panel.current?.contains(event.relatedTarget as Node)) close();
        }} onChange={event => { setQuery(event.target.value); setActive(0); setScrollRow(0); if (popup.current) popup.current.scrollTop = 0; }} />}
      {visible.length === 0 && <p className="dropdown-empty muted" role="status">No matches</p>}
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
            <span>{option.label}</span>{checked && <Check size={15} aria-hidden="true" />}
          </li>;
        })}
        {end < visible.length && <li role="presentation" aria-hidden="true" style={{ height: (visible.length - end) * rowHeight }} />}
      </ul></div>, menu.container)}
  </>;
}
