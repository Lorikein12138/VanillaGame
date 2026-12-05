import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { GameNotice } from '../shared/platform.ts';
import type { RiskCard, RiskTable } from '../shared/risk-300.ts';
import type { RiskMotionBatch } from './risk-notices.ts';

const duration = 520;
type TargetEffect = 'bombed' | 'frozen' | 'settlement' | 'protected' | 'busted';
type Flight = { id: number; card: RiskCard; from: DOMRect; flip: DOMRect; destination?: DOMRect; own: boolean; revealCurrent: boolean };
type Mark = { id: number; rect: DOMRect; effect: TargetEffect; zone: 'seat' | 'hand'; target: string; value?: number };
type Motion = { flight?: Flight; marks: Mark[] };

function cardFrom({ kind, value }: GameNotice): RiskCard | undefined {
  switch (kind) {
    case 'draw': case 'protected': case 'busted':
      return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 12 ? value : undefined;
    case 'shield': case 'shield-repeat':
      return 'shield';
    case 'special':
      if (value === 'bomb' || value === 'freeze' || value === 'settle') return value;
  }
}

function bounds(element?: Element | null) {
  if (!element) return;
  const rect = element.getBoundingClientRect();
  if (!rect.width || !rect.height || rect.bottom <= 0 || rect.right <= 0
    || rect.top >= window.innerHeight || rect.left >= window.innerWidth) return;
  const scrollArea = element.closest('.risk-hand, .risk-scores')?.getBoundingClientRect();
  if (scrollArea && (rect.bottom <= scrollArea.top || rect.top >= scrollArea.bottom
    || rect.right <= scrollArea.left || rect.left >= scrollArea.right)) return;
  return rect;
}

function position(rect: DOMRect): CSSProperties {
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
}

function collectMotion(board: HTMLElement, table: RiskTable, viewerId: string, events: readonly GameNotice[]): Motion {
  const workspace = board.closest('.room-workspace');
  const hand = board.querySelector('.risk-hand-seat[data-own]');
  const seat = (id: string) => workspace?.querySelector(`.risk-scores > [data-risk-seat="${CSS.escape(id)}"]`);
  const draw = events.findLast((event) => cardFrom(event) !== undefined);
  let flight: Flight | undefined;
  if (draw) {
    const card = cardFrom(draw)!;
    const from = bounds(board.querySelector('.risk-deck'));
    const flip = bounds(board.querySelector('.risk-face-up'));
    const sameCard = card === table.lastCard;
    const actor = draw.actorId ?? (sameCard ? table.lastDrawActorId : undefined);
    if (from && flip) {
      const own = actor === viewerId;
      const append = draw.kind === 'draw' || draw.kind === 'shield';
      const destination = append && actor
        ? bounds(own
          ? (sameCard && table.lastDrawActorId === actor ? hand?.querySelector(`[data-risk-card="${card}"]`) : undefined)
          : seat(actor)?.querySelector('.risk-preview-trigger'))
        : undefined;
      flight = { id: draw.id, card, from, flip, destination, own, revealCurrent: sameCard };
    }
  }

  const marks: Mark[] = [];
  for (const event of events) {
    let effect: TargetEffect;
    let target: string | undefined;
    switch (event.kind) {
      case 'bombed': case 'frozen':
        effect = event.kind;
        target = event.targetId ?? (event.actorId ? undefined : viewerId);
        break;
      case 'forced-settlement': case 'settled': case 'timed-settlement': case 'deck-settlement':
        effect = 'settlement';
        target = event.kind === 'forced-settlement' ? event.targetId ?? (event.actorId ? undefined : viewerId) : event.actorId ?? viewerId;
        break;
      case 'protected': case 'busted':
        effect = event.kind;
        target = event.actorId ?? (table.lastCard === event.value ? table.lastDrawActorId : undefined);
        break;
      default: continue;
    }
    if (!target) continue;
    const rect = bounds(seat(target));
    if (rect) marks.push({ id: event.id, effect, zone: 'seat', rect, target, value: typeof event.value === 'number' ? event.value : undefined });
    if (target === viewerId && (effect === 'bombed' || effect === 'busted' || effect === 'protected')) {
      const rect = bounds(hand);
      if (rect) marks.push({ id: event.id, effect, zone: 'hand', rect, target });
    }
  }
  return { flight, marks };
}

function AnimatedCard({ flight, back, face }: { flight: Flight; back: string; face: ReactNode }) {
  const { from, flip, destination } = flight;
  const x = (rect: DOMRect) => rect.x + rect.width / 2 - flip.x - flip.width / 2;
  const y = (rect: DOMRect) => rect.y + rect.height / 2 - flip.y - flip.height / 2;
  const style = {
    ...position(flip),
    '--from-x': `${x(from)}px`, '--from-y': `${y(from)}px`,
    '--to-x': `${destination ? x(destination) : 0}px`, '--to-y': `${destination ? y(destination) : 0}px`,
    '--to-size': destination ? Math.min(.85, destination.width / flip.width) : 1,
  } as CSSProperties;
  return <div className="risk-motion-flight" data-risk-flight={flight.card} data-destination={destination ? (flight.own ? 'hand' : 'seat') : 'reveal'} style={style}>
    <div className="risk-motion-turn"><img src={back} alt="" /><div className="risk-motion-front">{face}</div></div>
  </div>;
}

const effectCard: Partial<Record<TargetEffect, RiskCard>> = { bombed: 'bomb', frozen: 'freeze', protected: 'shield', settlement: 'settle' };

export function RiskMotion({ batch, board, table, viewerId, back, face }: {
  batch?: RiskMotionBatch; board: RefObject<HTMLDivElement | null>; table: RiskTable; viewerId: string; back: string; face(card: RiskCard): ReactNode;
}) {
  const [motion, setMotion] = useState<Motion>();
  const seen = useRef(0);
  useLayoutEffect(() => {
    if (!batch || !board.current) return;
    const last = batch.events.at(-1)!.id;
    if (last <= seen.current) return;
    seen.current = last;
    if (document.hidden || performance.now() - batch.observedAt > duration || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    setMotion(collectMotion(board.current, table, viewerId, batch.events));
  }, [batch, board, table, viewerId]);

  useEffect(() => {
    if (!motion) return;
    const preference = matchMedia('(prefers-reduced-motion: reduce)');
    const clear = () => setMotion(undefined);
    const timer = window.setTimeout(clear, duration + 50);
    preference.addEventListener('change', clear);
    window.addEventListener('resize', clear);
    window.addEventListener('scroll', clear, true);
    document.addEventListener('visibilitychange', clear);
    return () => {
      window.clearTimeout(timer);
      preference.removeEventListener('change', clear);
      window.removeEventListener('resize', clear);
      window.removeEventListener('scroll', clear, true);
      document.removeEventListener('visibilitychange', clear);
    };
  }, [motion]);

  if (!motion?.flight && !motion?.marks.length) return null;
  return createPortal(<div className="risk-motion" aria-hidden="true">
    {motion.flight && <div key={motion.flight.id}>
      {motion.flight.revealCurrent && <span className="risk-motion-reveal" style={position(motion.flight.flip)} />}
      <AnimatedCard flight={motion.flight} back={back} face={face(motion.flight.card)} />
    </div>}
    {motion.marks.map(({ id, effect, zone, target, rect, value }) => {
      const card = effectCard[effect];
      return <div key={`${id}:${zone}`} className="risk-motion-mark" data-risk-effect={effect} data-zone={zone} data-target={target} style={position(rect)}>
        {zone === 'seat' && card && <span className="risk-motion-symbol">{face(card)}</span>}
        {effect === 'settlement' && value !== undefined && <strong>+{value}</strong>}
      </div>;
    })}
  </div>, document.body);
}
