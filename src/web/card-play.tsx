import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { HandCard, JsonValue, MatchAction } from '../shared/platform.ts';

interface CardTarget {
  id: string;
  label: string;
  content?: ReactNode;
  blocked?: boolean;
}

interface CardPlayProps {
  hand: readonly HandCard[];
  actions: readonly MatchAction[];
  revision: number;
  busy: boolean;
  targets?: readonly CardTarget[];
  targetAccessory?: ReactNode;
  renderCard?(card: HandCard): ReactNode;
  submit(move: JsonValue): void;
}

interface Choice {
  target: CardTarget;
  action: MatchAction;
}

interface Pick {
  cardId: string;
  revision: number;
  button: HTMLButtonElement;
}

interface CardGesture extends Pick {
  pointerId: number;
  startX: number;
  startY: number;
  dragging: boolean;
}

const defaultTargets = [{ id: 'default', label: '出牌区' }] as const;
const dragThreshold = 8;

function CardLabel({ label }: { label: string }) {
  return <span>{label.split(' · ').map((part, index, parts) => <Fragment key={index}>
    {index > 0 && ' '}<span className="card-label-part">{part}{index < parts.length - 1 && ' ·'}</span>
  </Fragment>)}</span>;
}

export function CardActions({ hand, actions, busy, submit }: Omit<CardPlayProps, 'revision'>) {
  const ids = new Set(hand.flatMap(({ actionId, targetActions }) => [actionId, ...(targetActions ?? []).map((target) => target.actionId)]));
  const remaining = actions.filter(({ id }) => !ids.has(id));
  if (!remaining.length) return null;
  return <div className="room-actions">
    {remaining.map(({ id, label, move }) => <button key={id} className="primary" type="button" disabled={busy}
      onClick={() => submit(move)}>{label}</button>)}
  </div>;
}

export function CardPlay({ hand, actions, revision, busy, targets = defaultTargets, targetAccessory, renderCard, submit }: CardPlayProps) {
  const targetElements = useRef(new Map<string, HTMLDivElement>());
  const gesture = useRef<CardGesture>(null);
  const firstChoice = useRef<HTMLButtonElement>(null);
  const handRegion = useRef<HTMLDivElement>(null);
  const scrollHint = useId();
  const [handOverflows, setHandOverflows] = useState(false);
  const [pick, setPick] = useState<Pick>();
  const [preview, setPreview] = useState<{ cardId: string; x: number; y: number; targetId?: string }>();
  const [gestureNotice, setGestureNotice] = useState('');

  useLayoutEffect(() => {
    const region = handRegion.current;
    if (!region) return;
    function measure() {
      if (region) setHandOverflows(region.scrollWidth > region.clientWidth);
    }
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(region);
    return () => resize.disconnect();
  }, [hand.length]);

  const choices = useMemo(() => {
    const actionsById = new Map(actions.map((action) => [action.id, action]));
    const targetsById = new Map(targets.filter(({ blocked }) => !blocked).map((target) => [target.id, target]));
    return new Map(hand.map(({ id, actionId, targetActions }) => {
      const links = targetActions ?? (actionId ? [{ targetId: defaultTargets[0].id, actionId }] : []);
      const available = links.flatMap(({ targetId, actionId }): Choice[] => {
        const target = targetsById.get(targetId);
        const action = actionsById.get(actionId);
        return target && action ? [{ target, action }] : [];
      });
      return [id, available];
    }));
  }, [actions, hand, targets]);

  const cancelGesture = useCallback(() => {
    const current = gesture.current;
    if (!current) return;
    gesture.current = null;
    setPreview(undefined);
    if (current.button.hasPointerCapture(current.pointerId)) current.button.releasePointerCapture(current.pointerId);
  }, []);

  const dismissPick = useCallback((restoreFocus: boolean) => {
    if (restoreFocus) pick?.button.focus();
    setPick(undefined);
  }, [pick]);

  useLayoutEffect(() => {
    const current = gesture.current;
    if (current && (busy || current.revision !== revision || !choices.get(current.cardId)?.length)) {
      cancelGesture();
      setGestureNotice('牌桌已更新，请重新选择手牌。');
    }
    if (pick && (busy || pick.revision !== revision || (choices.get(pick.cardId)?.length ?? 0) < 2)) {
      dismissPick(!busy && pick.button.isConnected);
      setGestureNotice('牌桌已更新，请重新选择手牌。');
    }
  }, [busy, cancelGesture, choices, dismissPick, pick, revision]);

  useLayoutEffect(() => {
    if (pick) firstChoice.current?.focus();
  }, [pick]);

  useEffect(() => {
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      if (gesture.current?.dragging || pick) setGestureNotice('已取消选牌。');
      cancelGesture();
      if (pick) dismissPick(true);
    }
    function additionalFinger(event: PointerEvent) {
      if (event.pointerType === 'touch' && !event.isPrimary) cancelGesture();
    }
    window.addEventListener('keydown', escape);
    window.addEventListener('pointerdown', additionalFinger, true);
    return () => {
      window.removeEventListener('keydown', escape);
      window.removeEventListener('pointerdown', additionalFinger, true);
    };
  }, [cancelGesture, dismissPick, pick]);

  function hit(cardId: string, x: number, y: number) {
    return choices.get(cardId)?.find(({ target }) => {
      const rect = targetElements.current.get(target.id)?.getBoundingClientRect();
      return rect && x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
    });
  }

  function activate(cardId: string, button: HTMLButtonElement) {
    const available = choices.get(cardId);
    if (busy || !available?.length) return;
    setGestureNotice('');
    if (available.length === 1) {
      dismissPick(false);
      submit(available[0].action.move);
    } else setPick({ cardId, revision, button });
  }

  function start(event: ReactPointerEvent<HTMLButtonElement>, cardId: string) {
    if (busy || !event.isPrimary || event.button !== 0 || gesture.current) return;
    const { currentTarget: button, pointerId, clientX: startX, clientY: startY } = event;
    setGestureNotice('');
    button.setPointerCapture(pointerId);
    gesture.current = { pointerId, cardId, revision, button, startX, startY, dragging: false };
  }

  function move({ pointerId, pointerType, clientX, clientY }: ReactPointerEvent<HTMLButtonElement>) {
    const current = gesture.current;
    if (current?.pointerId !== pointerId) return;
    if (!current.dragging) {
      const dx = clientX - current.startX;
      const dy = clientY - current.startY;
      if (Math.hypot(dx, dy) <= dragThreshold) return;
      if (pointerType === 'touch' && -dy <= Math.abs(dx)) {
        cancelGesture();
        return;
      }
      dismissPick(false);
      current.dragging = true;
    }
    setPreview({ cardId: current.cardId, x: clientX, y: clientY, targetId: hit(current.cardId, clientX, clientY)?.target.id });
  }

  function finish(event: ReactPointerEvent<HTMLButtonElement>) {
    const current = gesture.current;
    if (current?.pointerId !== event.pointerId) return;
    const { clientX: x, clientY: y } = event;
    cancelGesture();
    if (event.button !== 0 || busy || current.revision !== revision) return;
    if (current.dragging) {
      const choice = hit(current.cardId, x, y);
      if (choice) submit(choice.action.move);
      else setGestureNotice('未出牌，请移到可用的落点。');
    } else if (Math.hypot(x - current.startX, y - current.startY) <= dragThreshold
      && current.button.contains(document.elementFromPoint(x, y))) activate(current.cardId, current.button);
  }

  function cancelPointer(event: ReactPointerEvent<HTMLButtonElement>) {
    if (gesture.current?.pointerId === event.pointerId) cancelGesture();
  }

  const playable = !busy && [...choices.values()].some((items) => items.length > 0);
  const dragged = preview && hand.find(({ id }) => id === preview.cardId);
  const selected = pick && hand.find(({ id }) => id === pick.cardId);
  const face = renderCard ?? ((card: HandCard) => <CardLabel label={card.label} />);
  return <div className="card-play">
    <span className="loading-text" role="status">{gestureNotice}</span>
    <div className="card-targets">
      {targetAccessory}
      {targets.map(({ id, label, content, blocked }) => {
        const over = preview?.targetId === id;
        const activeCard = dragged ?? selected;
        const available = activeCard && choices.get(activeCard.id)?.some(({ target }) => target.id === id);
        return <div key={id} className="card-drop" data-target={id} data-over={over || undefined}
          data-available={available || undefined} data-blocked={blocked || undefined}
          ref={(element) => { if (element) targetElements.current.set(id, element); else targetElements.current.delete(id); }}>
          {content ?? (over ? '松手出牌' : playable ? '拖到这里出牌' : label)}
          {content && over && <span className="card-drop-hint">松手出牌</span>}
        </div>;
      })}
    </div>
    <div className="card-hand-section">
      <div className="card-hand-heading">
        <h3 id={`${scrollHint}-heading`}>手牌</h3>
        {handOverflows && <p className="field-help" id={scrollHint}>左右滑动查看更多手牌</p>}
      </div>
      <div className="card-hand" ref={handRegion} role="region" aria-labelledby={`${scrollHint}-heading`}
        aria-describedby={handOverflows ? scrollHint : undefined} tabIndex={handOverflows ? 0 : undefined}>
        {hand.length === 0 && <p className="field-help">手牌已空</p>}
        {hand.map((card) => choices.get(card.id)?.length
          ? <button key={card.id} type="button" className="card-face card-control" disabled={busy} aria-label={card.label}
              aria-pressed={(choices.get(card.id)?.length ?? 0) > 1 ? pick?.cardId === card.id : undefined}
              onPointerDown={(event) => start(event, card.id)} onPointerMove={move}
              onPointerUp={finish} onPointerCancel={cancelPointer} onLostPointerCapture={cancelPointer}
              onMouseDown={(event) => {
                // Touch can emit a compatibility mousedown after pointerup has opened the chooser.
                if (pick?.cardId === card.id) event.preventDefault();
              }}
              onClick={(event) => {
                // Pointer gestures finish on pointerup. Keyboard and assistive clicks have no click count.
                if (event.detail === 0 && !gesture.current) activate(card.id, event.currentTarget);
              }}>{face(card)}</button>
          : <span key={card.id} className="card-face">{face(card)}</span>)}
      </div>
    </div>
    {selected && <div className="card-choices" role="group" aria-label={`为${selected.label}选择路线`}>
      {choices.get(selected.id)?.map(({ target, action }, index) => <button key={target.id} type="button" className="soft-button"
        ref={index === 0 ? firstChoice : undefined} disabled={busy} onClick={() => {
          dismissPick(false);
          submit(action.move);
        }}>出到{target.label}</button>)}
      <button type="button" className="text-button" onClick={() => dismissPick(true)}>取消选牌</button>
    </div>}
    {dragged && preview && createPortal(<span className="card-face card-preview" aria-hidden="true"
      style={{ left: preview.x, top: preview.y }}>{face(dragged)}</span>, document.body)}
  </div>;
}
