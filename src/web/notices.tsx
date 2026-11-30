import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

type Kind = 'error' | 'success' | 'info';
type Notice = { id: number; source: string; kind: Kind; text: string };
type NoticeQueue = {
  push(source: string, kind: Kind, text: string): void;
  cancel(source: string): void;
};

const Context = createContext<NoticeQueue | null>(null);

export function useNoticeSource() {
  const source = useId();
  const notices = useContext(Context);
  useEffect(() => () => notices?.cancel(source), [notices, source]);
  return useCallback((kind: Kind, text: string) => notices?.push(source, kind, text), [notices, source]);
}

function nativeField(target: EventTarget | null) {
  return target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement
    ? target : null;
}

export function NoticeProvider({ children, scope }: { children: ReactNode; scope: string }) {
  const [queue, setQueue] = useState<Notice[]>([]);
  const [leaving, setLeaving] = useState<number>();
  const [host] = useState(() => document.createElement('div'));
  const layer = useRef<HTMLDivElement>(null);
  const sequence = useRef(0);
  const active = queue[0];

  const push = useCallback((source: string, kind: Kind, text: string) => {
    if (!text.trim()) return;
    const notice = { id: ++sequence.current, source, kind, text };
    setQueue((pending) => [...pending, notice]);
  }, []);
  const cancel = useCallback((source: string) => setQueue((pending) => pending.filter((notice) => notice.source !== source)), []);
  const notices = useMemo(() => ({ push, cancel }), [push, cancel]);

  useEffect(() => {
    if (!active) return;
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const leave = window.setTimeout(() => setLeaving(active.id), 3000);
    const remove = window.setTimeout(() => setQueue((pending) => pending.filter(({ id }) => id !== active.id)), reduce ? 3000 : 3140);
    return () => {
      window.clearTimeout(leave);
      window.clearTimeout(remove);
    };
  }, [active]);

  useLayoutEffect(() => {
    function syncLayer(raise = false) {
      const modal = Array.from(document.querySelectorAll('dialog[open]')).at(-1);
      const parent = modal ?? document.body;
      if (host.parentElement !== parent) {
        parent.append(host);
        raise = true;
      }
      const element = layer.current;
      if (!element || typeof element.showPopover !== 'function') return;
      if (element.matches(':popover-open') && (raise || element.dataset.active !== 'true')) element.hidePopover();
      if (element.dataset.active === 'true' && !element.matches(':popover-open')) element.showPopover();
    }
    function toggle(event: Event) {
      if (event.target !== layer.current && (event as ToggleEvent).newState === 'open') syncLayer(true);
    }
    const observer = new MutationObserver((records) => {
      if (!host.isConnected || records.some(({ target, type }) => type === 'attributes' && target instanceof HTMLDialogElement)) syncLayer();
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['open'] });
    document.addEventListener('toggle', toggle, true);
    syncLayer(true);
    return () => {
      observer.disconnect();
      document.removeEventListener('toggle', toggle, true);
      host.remove();
    };
  }, [active?.id, host]);

  useEffect(() => {
    const source = 'native-validation';
    const marked = new WeakSet<HTMLElement>();
    let validationTimer: number | undefined;
    function invalid(event: Event) {
      const field = nativeField(event.target);
      if (!field) return;
      event.preventDefault();
      if (!field.hasAttribute('aria-invalid')) {
        field.setAttribute('aria-invalid', 'true');
        marked.add(field);
      }
      if (validationTimer !== undefined) return;
      // Native validation can dispatch one event per field before the submit task ends.
      validationTimer = window.setTimeout(() => {
        validationTimer = undefined;
        if (!field.isConnected) return;
        field.focus();
        push(source, 'error', field.validationMessage);
      }, 0);
    }
    function clearInvalid(event: Event) {
      const field = nativeField(event.target);
      if (!field || !marked.has(field) || !field.validity.valid) return;
      field.removeAttribute('aria-invalid');
      marked.delete(field);
    }
    document.addEventListener('invalid', invalid, true);
    document.addEventListener('input', clearInvalid, true);
    document.addEventListener('change', clearInvalid, true);
    return () => {
      window.clearTimeout(validationTimer);
      document.removeEventListener('invalid', invalid, true);
      document.removeEventListener('input', clearInvalid, true);
      document.removeEventListener('change', clearInvalid, true);
      cancel(source);
    };
  }, [scope, push, cancel]);

  return <Context.Provider value={notices}>
    {children}
    {createPortal(<>
      <div aria-live="assertive" aria-atomic="true" className="notice-live" role={active?.kind === 'error' ? 'alert' : undefined}>
        {active?.kind === 'error' ? active.text : ''}
      </div>
      <div aria-live="polite" aria-atomic="true" className="notice-live" role={active && active.kind !== 'error' ? 'status' : undefined}>
        {active && active.kind !== 'error' ? active.text : ''}
      </div>
      <div ref={layer} popover="manual" aria-hidden="true" className="notice-layer" data-active={!!active}>
        {active && <div key={active.id} className="app-notice" data-kind={active.kind} data-leaving={leaving === active.id}>{active.text}</div>}
      </div>
    </>, host)}
  </Context.Provider>;
}
