import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import type { HandCard, JsonValue, MatchAction } from '../shared/platform.ts';

interface CardPlayProps {
  hand: readonly HandCard[];
  actions: readonly MatchAction[];
  revision: number;
  busy: boolean;
  submit(move: JsonValue): void;
}

interface CardGesture {
  pointerId: number;
  cardId: string;
  actionId: string;
  revision: number;
  button: HTMLButtonElement;
  startX: number;
  startY: number;
  dragging: boolean;
}

const dragThreshold = 8;

export function CardPlay({ hand, actions, revision, busy, submit }: CardPlayProps) {
  const drop = useRef<HTMLDivElement>(null);
  const gesture = useRef<CardGesture>(null);
  const [preview, setPreview] = useState<{ cardId: string; x: number; y: number; overDrop: boolean }>();
  const actionsById = useMemo(() => new Map(actions.map((action) => [action.id, action])), [actions]);

  const cancel = useCallback(() => {
    const current = gesture.current;
    if (!current) return;
    gesture.current = null;
    setPreview(undefined);
    if (current.button.hasPointerCapture(current.pointerId)) current.button.releasePointerCapture(current.pointerId);
  }, []);

  useLayoutEffect(() => {
    const current = gesture.current;
    if (!current) return;
    const card = hand.find(({ id }) => id === current.cardId);
    if (busy || current.revision !== revision || card?.actionId !== current.actionId || !actionsById.has(current.actionId)) cancel();
  }, [actionsById, busy, cancel, hand, revision]);

  useEffect(() => {
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') cancel();
    }
    function additionalFinger(event: PointerEvent) {
      if (event.pointerType === 'touch' && !event.isPrimary) cancel();
    }
    window.addEventListener('keydown', escape);
    window.addEventListener('pointerdown', additionalFinger, true);
    return () => {
      window.removeEventListener('keydown', escape);
      window.removeEventListener('pointerdown', additionalFinger, true);
    };
  }, [cancel]);

  function overDrop(x: number, y: number) {
    const rect = drop.current?.getBoundingClientRect();
    return !!rect && x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
  }

  function start(event: ReactPointerEvent<HTMLButtonElement>, cardId: string, actionId: string) {
    if (busy || !event.isPrimary || event.button !== 0 || gesture.current) return;
    const { currentTarget: button, pointerId, clientX: startX, clientY: startY } = event;
    button.setPointerCapture(pointerId);
    gesture.current = { pointerId, cardId, actionId, revision, button, startX, startY, dragging: false };
  }

  function move({ pointerId, pointerType, clientX, clientY }: ReactPointerEvent<HTMLButtonElement>) {
    const current = gesture.current;
    if (current?.pointerId !== pointerId) return;
    if (!current.dragging) {
      const dx = clientX - current.startX;
      const dy = clientY - current.startY;
      if (Math.hypot(dx, dy) <= dragThreshold) return;
      if (pointerType === 'touch' && -dy <= Math.abs(dx)) {
        cancel();
        return;
      }
      current.dragging = true;
    }
    setPreview({ cardId: current.cardId, x: clientX, y: clientY, overDrop: overDrop(clientX, clientY) });
  }

  function finish(event: ReactPointerEvent<HTMLButtonElement>, action: MatchAction) {
    const current = gesture.current;
    if (current?.pointerId !== event.pointerId) return;
    const { clientX: x, clientY: y } = event;
    const accepted = current.dragging ? overDrop(x, y)
      : Math.hypot(x - current.startX, y - current.startY) <= dragThreshold
        && current.button.contains(document.elementFromPoint(x, y));
    cancel();
    if (accepted && event.button === 0 && !busy && current.revision === revision && current.actionId === action.id) submit(action.move);
  }

  function cancelPointer(event: ReactPointerEvent<HTMLButtonElement>) {
    if (gesture.current?.pointerId === event.pointerId) cancel();
  }

  const playable = hand.some(({ actionId }) => actionId !== undefined && actionsById.has(actionId));
  const dragged = preview && hand.find(({ id }) => id === preview.cardId);
  return <div className="card-play">
    <div className="card-drop" ref={drop} data-over={preview?.overDrop || undefined}>
      {preview?.overDrop ? '松手出牌' : playable && !busy ? '拖到这里出牌' : '出牌区'}
    </div>
    <div className="card-hand" role="group" aria-label="手牌">
      {hand.length === 0 && <p className="field-help">手牌已空</p>}
      {hand.map(({ id, label, actionId }) => {
        const action = actionId === undefined ? undefined : actionsById.get(actionId);
        return action ? <button key={id} type="button" className="card-face card-control" disabled={busy}
          onPointerDown={(event) => start(event, id, action.id)} onPointerMove={move}
          onPointerUp={(event) => finish(event, action)} onPointerCancel={cancelPointer} onLostPointerCapture={cancelPointer}
          onClick={(event) => {
            // A pointer release already handled the gesture. Native keyboard and assistive clicks have no click count.
            if (event.detail === 0 && !busy && !gesture.current) submit(action.move);
          }}>{label}</button> : <span key={id} className="card-face">{label}</span>;
      })}
    </div>
    {dragged && preview && createPortal(<span className="card-face card-preview" aria-hidden="true"
      style={{ left: preview.x, top: preview.y }}>{dragged.label}</span>, document.body)}
  </div>;
}
