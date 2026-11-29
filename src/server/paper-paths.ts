import { z } from 'zod';
import { paperCardLabel, paperColors, paperLanes, paperPaths } from '../shared/paper-paths.ts';
import type { PaperCard, PaperColor, PaperLane, PaperTable } from '../shared/paper-paths.ts';
import type { JsonValue, MatchAction } from '../shared/platform.ts';
import { defineGame } from './game-module.ts';
import type { GameSeat } from './game-module.ts';

const colors = Object.keys(paperColors) as PaperColor[];
const lanes = ['left', 'right'] as const;
const deck = colors.flatMap((color): PaperCard[] => [
  ...[1, 2, 3, 4, 5, 6].flatMap((value) =>
    [1, 2].map((copy) => ({ id: `${color}-${value}-${copy}`, color, value }))),
  ...(['block', 'reroute', 'link'] as const).map((value) => ({ id: `${color}-${value}`, color, value })),
]);
const cards = new Map(deck.map((card) => [card.id, card]));
const cardId = z.string().refine((id) => cards.has(id));
const laneShape = z.enum(lanes);
const stateShape = z.strictObject({
  bonusLane: laneShape.nullable().default(null),
  lanes: z.strictObject({ left: cardId, right: cardId }),
  blocked: laneShape.nullable(),
  hands: z.array(z.array(cardId)),
  draw: z.array(cardId),
  recycle: z.array(cardId),
  turn: z.number().int().nonnegative(),
  passes: z.number().int().nonnegative(),
  finish: z.strictObject({
    seats: z.array(z.number().int().nonnegative()).min(1),
  }).nullable(),
});
const moveShape = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('play'), cardId, lane: laneShape }),
  z.strictObject({ type: z.literal('draw') }),
  z.strictObject({ type: z.literal('pass') }),
  z.strictObject({ type: z.literal('end-link') }),
]);
type State = z.infer<typeof stateShape>;
type Play = Extract<z.infer<typeof moveShape>, { type: 'play' }>;

function ordered(seats: readonly GameSeat[]) {
  return [...seats].sort((a, b) => a.seat - b.seat);
}

function shuffled(ids: readonly string[], random: () => number) {
  const result = [...ids];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [result[index], result[swap]] = [result[swap], result[index]];
  }
  return result;
}

function openingCard(draw: string[], skipped: string[]) {
  const index = draw.findIndex((id) => typeof cards.get(id)!.value === 'number');
  if (index === -1) throw new Error('Missing numeric opening card');
  const selected = draw.splice(0, index + 1);
  const top = selected.pop()!;
  skipped.push(...selected);
  return top;
}

function legalLanes(state: State, cardId: string): PaperLane[] {
  const card = cards.get(cardId)!;
  return lanes.filter((lane) => {
    if (state.blocked === lane || (state.bonusLane !== null && state.bonusLane !== lane)) return false;
    const top = cards.get(state.lanes[lane])!;
    return card.value === 'reroute' || card.color === top.color
      || (typeof card.value === 'number' && card.value === top.value);
  });
}

function canPlay(state: State, hand: readonly string[]) {
  return hand.some((id) => legalLanes(state, id).length > 0);
}

function canDraw(state: State) {
  return state.draw.length > 0 || state.recycle.length > 0;
}

function advance(state: State) {
  state.turn = (state.turn + 1) % state.hands.length;
  state.blocked = null;
  state.bonusLane = null;
}

function concludePass(state: State) {
  if (state.passes < state.hands.length) return;
  for (let offset = 0; offset < state.hands.length; offset += 1) {
    const index = (state.turn + offset) % state.hands.length;
    if (canPlay(state, state.hands[index])) {
      state.turn = index;
      state.passes = 0;
      return;
    }
  }
  const fewest = Math.min(...state.hands.map((hand) => hand.length));
  state.finish = { seats: state.hands.flatMap((hand, index) => hand.length === fewest ? [index] : []) };
}

function play(state: State, move: Play) {
  const hand = state.hands[state.turn];
  const index = hand.indexOf(move.cardId);
  if (index === -1 || !legalLanes(state, move.cardId).includes(move.lane)) return { ok: false } as const;

  hand.splice(index, 1);
  state.recycle.push(state.lanes[move.lane]);
  state.lanes[move.lane] = move.cardId;
  state.passes = 0;
  const { value } = cards.get(move.cardId)!;
  if (hand.length === 0) {
    state.finish = { seats: [state.turn] };
    state.blocked = null;
    state.bonusLane = null;
  } else {
    if (value === 'link' && state.bonusLane === null) {
      state.bonusLane = move.lane === 'left' ? 'right' : 'left';
      if (canPlay(state, hand)) return { ok: true, state } as const;
    }
    advance(state);
    if (value === 'block') state.blocked = move.lane;
  }
  return { ok: true, state } as const;
}

export const paperPathsModule = defineGame(paperPaths, {
  crossSession: { absence: 'wait-for-return' },
  parseState: (state) => stateShape.parse(state),
  parseMove: (move) => moveShape.safeParse(move).data,
  setup({ seats, random }): State {
    let draw = shuffled(deck.map(({ id }) => id), random);
    const hands = ordered(seats).map(() => draw.splice(0, 5));
    const skipped: string[] = [];
    const left = openingCard(draw, skipped);
    const right = openingCard(draw, skipped);
    if (skipped.length > 0) draw = shuffled([...draw, ...skipped], random);
    return {
      bonusLane: null, lanes: { left, right }, blocked: null, hands, draw, recycle: [],
      turn: Math.floor(random() * seats.length), passes: 0, finish: null,
    };
  },
  applyMove(state, move, actor, { seats, random }) {
    if (state.finish || actor.id !== ordered(seats)[state.turn]?.id) return { ok: false };
    if (move.type === 'play') return play(state, move);
    if (state.bonusLane !== null) {
      if (move.type !== 'end-link') return { ok: false };
      advance(state);
      return { ok: true, state };
    }
    if (move.type === 'end-link') return { ok: false };
    if (canPlay(state, state.hands[state.turn]) || (move.type === 'draw') !== canDraw(state)) return { ok: false };

    if (move.type === 'draw') {
      if (state.draw.length === 0) {
        state.draw = shuffled(state.recycle, random);
        state.recycle = [];
      }
      state.hands[state.turn].push(state.draw.shift()!);
      state.passes = 0;
    } else state.passes += 1;
    advance(state);
    if (move.type === 'pass') concludePass(state);
    return { ok: true, state };
  },
  viewerState(state, actor, seats) {
    const ring = ordered(seats);
    const currentSeat = ring[state.turn].seat;
    const index = ring.findIndex(({ id }) => id === actor.id);
    const ownTurn = state.finish === null && index === state.turn;
    const hand = state.hands[index].map((id) => cards.get(id)!);
    const actions: MatchAction[] = [];
    const cardPlay = { hand: hand.map((card) => {
      const label = paperCardLabel(card);
      const targetActions = ownTurn ? legalLanes(state, card.id).map((lane) => {
        const id = `play:${card.id}:${lane}`;
        actions.push({ id, label: `将${label}打到${paperLanes[lane]}`, move: { type: 'play', cardId: card.id, lane } });
        return { targetId: lane, actionId: id };
      }) : [];
      return { id: card.id, label, targetActions: targetActions.length ? targetActions : undefined };
    }) };
    if (ownTurn && state.bonusLane !== null) {
      actions.push({ id: 'end-link', label: '结束连行', move: { type: 'end-link' } });
    } else if (ownTurn && actions.length === 0) {
      actions.push(canDraw(state)
        ? { id: 'draw', label: '摸一张并结束回合', move: { type: 'draw' } }
        : { id: 'pass', label: '跳过回合', move: { type: 'pass' } });
    }
    const details: PaperTable = {
      bonusLane: state.bonusLane,
      lanes: { left: cards.get(state.lanes.left)!, right: cards.get(state.lanes.right)! },
      blocked: state.blocked,
      currentSeat,
      counts: ring.map(({ seat }, index) => ({ seat, remaining: state.hands[index].length })),
      drawCount: state.draw.length || state.recycle.length,
      hand,
    };
    return {
      summary: state.finish ? '对局结束' : ownTurn ? '轮到你' : `轮到 ${currentSeat} 号座位`,
      actions,
      details: details satisfies JsonValue,
      cardPlay,
    };
  },
  getResult(state, seats) {
    const finish = state.finish;
    if (!finish) return null;
    return ordered(seats).map(({ id }, index) => ({
      playerId: id,
      outcome: finish.seats.includes(index) ? (finish.seats.length === 1 ? 'win' : 'draw') : 'loss',
    }));
  },
});
