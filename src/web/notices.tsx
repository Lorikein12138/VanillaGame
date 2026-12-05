import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

type Kind = 'error' | 'success' | 'info';
type Placement = 'floating' | 'table';
type Notice = { id: number; source: string; kind: Kind; text: string; placement: Placement };
type NoticeQueue = {
  push(source: string, kind: Kind, text: string, placement?: Placement): void;
  cancel(source: string): void;
};

const Context = createContext<NoticeQueue | null>(null);
const TableNoticeContext = createContext<{ notices: Notice[]; remove(id: number): void } | null>(null);

export function TableNotices({ compact = false }: { compact?: boolean }) {
  const table = useContext(TableNoticeContext);
  const [focused, setFocused] = useState(false);
  if (!table || (!table.notices.length && !focused)) return null;
  const notices = compact ? table.notices.toReversed() : table.notices;
  return <div className="table-notices" role={compact ? 'region' : undefined} aria-label={compact ? '牌桌通知' : undefined}
    tabIndex={compact ? (notices.length ? 0 : -1) : undefined} aria-hidden={compact ? undefined : true}
    onFocus={compact ? () => setFocused(true) : undefined} onBlur={compact ? () => setFocused(false) : undefined}>
    {notices.map((notice) => <VisibleNotice key={notice.id} notice={notice} remove={table.remove} />)}
    {!notices.length && <p className="table-notices-empty">暂无通知</p>}
  </div>;
}

function VisibleNotice({ notice, remove }: { notice: Notice; remove(id: number): void }) {
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const leave = window.setTimeout(() => setLeaving(true), 3000);
    const expire = window.setTimeout(() => remove(notice.id), reduce ? 3000 : 3140);
    return () => {
      window.clearTimeout(leave);
      window.clearTimeout(expire);
    };
  }, [notice.id, remove]);
  return <div className="app-notice" data-kind={notice.kind} data-leaving={leaving}>{notice.text}</div>;
}

export function useNoticeSource(placement: Placement = 'floating', enabled = true) {
  const source = useId();
  const notices = useContext(Context);
  useEffect(() => {
    if (enabled) return () => notices?.cancel(source);
  }, [enabled, notices, source]);
  return useCallback((kind: Kind, text: string) => notices?.push(source, kind, text, placement), [notices, placement, source]);
}

function nativeField(target: EventTarget | null) {
  return target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement
    ? target : null;
}

export function NoticeProvider({ children, scope }: { children: ReactNode; scope: string }) {
  const [queue, setQueue] = useState<Notice[]>([]);
  const [host] = useState(() => document.createElement('div'));
  const layer = useRef<HTMLDivElement>(null);
  const sequence = useRef(0);
  const floating = queue.filter(({ placement }) => placement === 'floating');
  const table = queue.filter(({ placement }) => placement === 'table');
  const active = floating.length > 0;

  const push = useCallback((source: string, kind: Kind, text: string, placement: Placement = 'floating') => {
    if (!text.trim()) return;
    const notice = { id: ++sequence.current, source, kind, text, placement };
    setQueue((pending) => [...pending.slice(-2), notice]);
  }, []);
  const remove = useCallback((id: number) => setQueue((pending) => pending.filter((notice) => notice.id !== id)), []);
  const cancel = useCallback((source: string) => setQueue((pending) => pending.filter((notice) => notice.source !== source)), []);
  const notices = useMemo(() => ({ push, cancel }), [push, cancel]);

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
  }, [active, host]);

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
    <TableNoticeContext.Provider value={{ notices: table, remove }}>
      {children}
    </TableNoticeContext.Provider>
    {createPortal(<>
      <div aria-live="assertive" aria-relevant="additions text" className="notice-live" role={queue.some(({ kind }) => kind === 'error') ? 'alert' : undefined}>
        {queue.filter(({ kind }) => kind === 'error').map(({ id, text }) => <div key={id}>{text}</div>)}
      </div>
      <div aria-live="polite" aria-relevant="additions text" className="notice-live" role={queue.some(({ kind }) => kind !== 'error') ? 'status' : undefined}>
        {queue.filter(({ kind }) => kind !== 'error').map(({ id, text }) => <div key={id}>{text}</div>)}
      </div>
      <div ref={layer} popover="manual" aria-hidden="true" className="notice-layer" data-active={active}>
        {floating.map((notice) => <VisibleNotice key={notice.id} notice={notice} remove={remove} />)}
      </div>
    </>, host)}
  </Context.Provider>;
}
