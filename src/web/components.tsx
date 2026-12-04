import { useEffect, useId, useRef, useState } from 'react';
import type { ComponentPropsWithoutRef, KeyboardEvent, ReactNode } from 'react';
import type { FeedbackContent } from './api.ts';
import { useNoticeSource } from './notices.tsx';

export function focusSection(id: string) {
  const section = document.getElementById(id);
  section?.focus({ preventScroll: true });
  section?.scrollIntoView();
}

export function Feedback({ error, notice }: { error?: FeedbackContent; notice?: FeedbackContent }) {
  const push = useNoticeSource();
  useEffect(() => {
    if (error) push('error', typeof error === 'string' ? error : error.text);
  }, [error, push]);
  useEffect(() => {
    if (notice) push('success', typeof notice === 'string' ? notice : notice.text);
  }, [notice, push]);
  return null;
}

export function LoadingGlyph({ active = true }: { active?: boolean }) {
  return <span className="loading-glyph" data-inactive={!active || undefined} aria-hidden="true" />;
}

export function LoadingIndicator({ message, className = '', inline }: { message: string; className?: string; inline?: boolean }) {
  return <span role="status" className={`loading-indicator ${className}`} data-inline={inline || undefined}>
    <LoadingGlyph />
    <span className="loading-text">{message}</span>
  </span>;
}

export function LoadingButton({ pending, progress, children, className, ...props }: ComponentPropsWithoutRef<'button'> & {
  pending: boolean; progress: string;
}) {
  return <>
    <button {...props} className={`${className ?? ''} loading-button`}>
      <span className="loading-button-label">{children}</span>
      <LoadingGlyph active={pending} />
    </button>
    <span className="loading-text" aria-live="polite" aria-atomic="true">{pending ? progress : ''}</span>
  </>;
}

export function Page({ title, intro, children, backHref = '/', backLabel = '主页', workbench, titleAction, documentTitle, className }: {
  title: string; intro?: string; children: ReactNode; backHref?: string; backLabel?: string;
  workbench?: boolean; titleAction?: ReactNode; documentTitle?: string; className?: string;
}) {
  useEffect(() => { document.title = `${documentTitle ?? title} · VanillaGame`; }, [documentTitle, title]);
  return <div className={['page', workbench && 'workbench-page', className].filter(Boolean).join(' ')}>
    {!workbench && <a className="back-link" href={backHref}>返回{backLabel}</a>}
    <header className="page-heading">
      <h1 tabIndex={-1}>{title}</h1>
      {titleAction}
      {intro && <p>{intro}</p>}
    </header>
    {children}
  </div>;
}

interface Option<T> { value: T; label: string }

export function Dropdown<T extends string>({ label, value, options, onChange, describedBy }: {
  label: string;
  value: T;
  options: readonly Option<T>[];
  onChange: (value: T) => void;
  describedBy?: string;
}) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const selected = options.findIndex((option) => option.value === value);

  useEffect(() => {
    if (!open) return;
    list.current?.focus();
    function closeOutside(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, [open]);

  useEffect(() => {
    if (open) document.getElementById(`${id}-${active}`)?.scrollIntoView({ block: 'nearest' });
  }, [active, id, open]);

  function show(position: number) {
    setActive(Math.max(0, position));
    setOpen(true);
  }

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  function choose(position: number) {
    onChange(options[position].value);
    close();
  }

  function keyboard(event: KeyboardEvent<HTMLDivElement>) {
    switch (event.key) {
      case 'ArrowDown': setActive(Math.min(active + 1, options.length - 1)); break;
      case 'ArrowUp': setActive(Math.max(active - 1, 0)); break;
      case 'Home': setActive(0); break;
      case 'End': setActive(options.length - 1); break;
      case 'Enter':
      case ' ': choose(active); break;
      case 'Escape': close(); break;
      case 'Tab':
        if (!event.shiftKey) return;
        close();
        break;
      default: return;
    }
    event.preventDefault();
  }

  return <div className="dropdown field" ref={root}
    onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
    <span id={`${id}-label`}>{label}</span>
    <button className="dropdown-trigger" type="button" ref={trigger} aria-labelledby={`${id}-label ${id}-value`}
      aria-describedby={describedBy} aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? `${id}-list` : undefined}
      onClick={() => open ? close() : show(selected)}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        show(selected);
      }}>
      <span id={`${id}-value`}>{options[selected]?.label}</span><span className="chevron" aria-hidden="true" />
    </button>
    {open && <div id={`${id}-list`} className="dropdown-list" role="listbox" aria-labelledby={`${id}-label`}
      aria-activedescendant={`${id}-${active}`} tabIndex={-1} ref={list} onKeyDown={keyboard}>
      {options.map((option, index) => <div key={option.value} id={`${id}-${index}`} role="option"
        aria-selected={option.value === value} data-active={index === active} className="dropdown-option"
        onPointerDown={(event) => { if (event.pointerType === 'mouse') event.preventDefault(); }}
        onMouseMove={() => setActive(index)} onClick={() => choose(index)}>{option.label}</div>)}
    </div>}
  </div>;
}
