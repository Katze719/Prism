import { Check, ChevronDown } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';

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

export function Dropdown<T extends Value>({ label, value, options, onChange, name, caption, icon, className, disabled }: {
  label: string; value: T | undefined; options: readonly DropdownOption<T>[];
  onChange: (value: T) => void; name?: string; caption?: string; icon?: ReactNode; className?: string; disabled?: boolean;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLUListElement>(null);
  const typeahead = useRef({ text: '', at: 0 });
  const [menu, setMenu] = useState<Menu | null>(null);
  const [active, setActive] = useState(0);
  const [scrollRow, setScrollRow] = useState(0);
  const virtual = options.length > 100;
  const first = virtual ? Math.min(Math.max(0, scrollRow - 6), options.length - renderRows) : 0;
  const end = virtual ? Math.min(options.length, first + renderRows) : options.length;
  const selected = options.findIndex(option => option.value === value);
  const highlighted = Math.min(active, options.length - 1);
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
    typeahead.current = { text: '', at: 0 };
  };
  const choose = (index: number) => {
    const option = options[index];
    if (option && option.value !== value) onChange(option.value);
    close();
  };

  useLayoutEffect(() => {
    const button = trigger.current;
    if (!container || !button) return;
    const reposition = (event?: Event) => {
      if (event?.target === popup.current) return;
      setMenu(positionMenu(button, container));
    };
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!(button.closest('label') ?? button).contains(target) && !popup.current?.contains(target)) close();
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

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const { key } = event;
    if (key === 'Tab') { close(); return; }
    if (key === 'Escape') {
      if (menu) { event.preventDefault(); event.stopPropagation(); close(); }
      return;
    }
    if (key === 'Enter' || key === ' ') {
      event.preventDefault();
      if (menu) choose(highlighted); else open(selected);
      return;
    }
    if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End') {
      event.preventDefault();
      const last = options.length - 1;
      const next = key === 'Home' ? 0 : key === 'End' ? last :
        !menu ? (selected < 0 && key === 'ArrowUp' ? last : selected) :
          Math.max(0, Math.min(last, highlighted + (key === 'ArrowDown' ? 1 : -1)));
      if (menu) setActive(next); else open(next);
      return;
    }
    if (key.length !== 1 || event.ctrlKey || event.altKey || event.metaKey || event.nativeEvent.isComposing) return;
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

  const text = options[selected]?.label ?? 'Select…';
  return <>
    <button ref={trigger} type="button" role="combobox" className={`dropdown-trigger${className ? ' ' + className : ''}`}
      aria-label={label} aria-haspopup="listbox" aria-expanded={Boolean(menu)} aria-controls={menu ? id : undefined}
      aria-activedescendant={menu && highlighted >= first && highlighted < end ? `${id}-${highlighted}` : undefined}
      disabled={disabled || !options.length} onClick={() => menu ? close() : open(selected)}
      onBlur={event => { if (event.relatedTarget) close(); }} onKeyDown={onKeyDown}>
      {icon}
      {caption && <span className="dropdown-caption">{caption}</span>}
      <span className="dropdown-value" title={text}>{text}</span>
      <ChevronDown className="dropdown-chevron" size={15} aria-hidden="true" />
    </button>
    {name && <input type="hidden" name={name} value={value ?? ''} disabled={disabled || !options.length} />}
    {menu && createPortal(
      <ul ref={popup} id={id} role="listbox" aria-label={label} className="dropdown-menu" style={menu.style}
        onScroll={virtual ? event => setScrollRow(Math.floor(event.currentTarget.scrollTop / rowHeight)) : undefined}>
        {first > 0 && <li role="presentation" aria-hidden="true" style={{ height: first * rowHeight }} />}
        {options.slice(first, end).map((option, relative) => {
          const index = first + relative;
          return <li id={`${id}-${index}`} key={option.value} role="option"
            aria-selected={index === selected} aria-posinset={index + 1} aria-setsize={options.length}
            className={virtual ? 'dropdown-virtual-row' : undefined} style={virtual ? { height: rowHeight } : undefined} title={virtual ? option.label : undefined}
            data-active={index === highlighted}
            onPointerMove={event => { if (event.pointerType !== 'touch') setActive(index); }}
            onMouseDown={event => event.preventDefault()} onClick={() => choose(index)}>
            <span>{option.label}</span>{index === selected && <Check size={15} aria-hidden="true" />}
          </li>;
        })}
        {end < options.length && <li role="presentation" aria-hidden="true" style={{ height: (options.length - end) * rowHeight }} />}
      </ul>, menu.container)}
  </>;
}
