import { X } from 'lucide-react';
import { useLayoutEffect, useRef } from 'react';
import type { ReactNode, RefObject } from 'react';

export function Modal({ title, close, children, width = '', initialFocus, closeDisabled = false }: {
  title: string; close: () => void; children: ReactNode; width?: string; initialFocus?: RefObject<HTMLElement | null>; closeDisabled?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    initialFocus?.current?.focus({ preventScroll: true });
    return () => dialog?.close();
  }, [initialFocus]);
  return <dialog ref={ref} className={`modal ${width}`} aria-label={title} onCancel={event => {
    event.stopPropagation(); event.preventDefault(); if (!closeDisabled) close();
  }} onClick={event => { if (event.target === event.currentTarget && !closeDisabled) close(); }}>
    <div className="modal-inner">
      <header><h2>{title}</h2><button className="icon-button" aria-label="Close dialog" onClick={close} disabled={closeDisabled} type="button"><X size={19} /></button></header>
      {children}
    </div>
  </dialog>;
}
