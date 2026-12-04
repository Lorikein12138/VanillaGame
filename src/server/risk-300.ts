import { z } from 'zod';
import { legacyRiskGame, riskDecisionSeconds, riskGame, riskSpecials } from '../shared/risk-300.ts';
import type { RiskTable } from '../shared/risk-300.ts';
import type { JsonValue, MatchAction } from '../shared/platform.ts';
import { defineGame } from './game-module.ts';
import type { GameSeat } from './game-module.ts';
import {
  advanceRiskTurn, availableTargets, bankRiskSeat, basePoints, firstCircle, longestRiskRun,
  revealRiskCard, riskCardIndex, riskCards, riskDeck, targetRiskSeat,
} from './risk-rules.ts';
import type { Settlement, TargetCard } from './risk-rules.ts';
import { chooseRiskMove } from './risk-strategy.ts';

export { longestRiskRun } from './risk-rules.ts';

const numberCard = z.number().int().min(1).max(12);
const targetCard = z.enum(['bomb', 'freeze', 'settle']);
const card = z.union([numberCard, targetCard, z.literal('shield')]);
const noticeHistoryLimit = 64;
const noticeState = z.strictObject({
  id: z.number().int().positive(), recipient: z.string().optional(),
  actorId: z.string().optional(), targetId: z.string().optional(),
  kind: z.enum(['draw', 'protected', 'busted', 'shield', 'shield-repeat', 'special', 'bombed', 'frozen',
    'settled', 'timed-settlement', 'deck-settlement', 'forced-settlement']),
  value: z.union([z.number().int().nonnegative(), targetCard]).optional(),
});
const seatState = z.strictObject({
  numbers: z.array(numberCard), shield: z.boolean(), frozen: z.boolean(), opened: z.boolean(),
  score: z.number().int().nonnegative(), roundPoints: z.number().int().nonnegative(),
  status: z.enum(['active', 'banked', 'busted']),
});
const stateSchema = z.strictObject({
  round: z.number().int().positive(), start: z.number().int().nonnegative(), current: z.number().int().nonnegative(),
  players: z.array(seatState).min(2).max(8), deck: z.array(card), pending: targetCard.nullable(),
  winner: z.number().int().nonnegative().nullable(), lastCard: card.nullable(), lastDrawActorId: z.string().optional(), event: z.string(),
  notices: z.array(noticeState).max(noticeHistoryLimit).optional(),
  revealed: z.array(z.number()).optional(),
});
const moveSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('draw') }), z.strictObject({ type: z.literal('settle') }),
  z.strictObject({ type: z.literal('target'), playerId: z.string() }), z.strictObject({ type: z.literal('timeout') }),
]);
type State = z.infer<typeof stateSchema>;
type Move = z.infer<typeof moveSchema>;
type Notice = z.infer<typeof noticeState>;

const ordered = (seats: readonly GameSeat[]) => [...seats].sort((first, second) => first.seat - second.seat);
const seatText = (ring: readonly GameSeat[], index: number) => `${ring[index].seat} 号位`;

function makeRound(scores: readonly number[], round: number, start: number, random: () => number, event = ''): State {
  const shuffled = [...riskDeck];
  for (let index = shuffled.length - 1; index > 0; index--) {
    const target = Math.floor(random() * (index + 1));
    [shuffled[index], shuffled[target]] = [shuffled[target], shuffled[index]];
  }
  return {
    round, start, current: start, deck: shuffled, pending: null, winner: null, lastCard: null, event,
    revealed: riskCards.map(() => 0),
    players: scores.map((score) => ({ numbers: [], shield: false, frozen: false, opened: false, score, roundPoints: 0, status: 'active' })),
  };
}

function notify(state: State, actorId: string, kind: Notice['kind'], value?: Notice['value'], targetId?: string) {
  const history = state.notices ?? [];
  state.notices = [...history.slice(1 - noticeHistoryLimit), {
    id: (history.at(-1)?.id ?? 0) + 1, actorId, kind,
    ...(value === undefined ? {} : { value }), ...(targetId === undefined ? {} : { targetId }),
  }];
}

function announceBank(state: State, ring: readonly GameSeat[]) {
  return (index: number, reason: Settlement) => {
    const { roundPoints } = state.players[index];
    state.event = `${seatText(ring, index)}结算 ${roundPoints} 分。`;
    if (reason === 'forced-settlement') notify(state, ring[state.current].id, reason, roundPoints, ring[index].id);
    else notify(state, ring[index].id, reason, roundPoints);
  };
}

function next(state: State, ring: readonly GameSeat[], random: () => number) {
  const size = ring.length;
  if (!advanceRiskTurn(state, state.deck.length, announceBank(state, ring))) return state;
  const scores = state.players.map(({ score }) => score);
  const points = state.players.map(({ roundPoints }, index) => `${seatText(ring, index)} ${roundPoints} 分`).join('，');
  return {
    ...makeRound(scores, state.round + 1, (state.start + 1) % size, random, `第 ${state.round} 轮结束。${points}。`),
    notices: state.notices,
  };
}

function draw(state: State, ring: readonly GameSeat[]) {
  const value = state.deck.pop();
  if (value === undefined) throw new Error('A draw decision cannot have an empty deck');
  if (state.revealed?.length === riskCards.length) state.revealed[riskCardIndex(value)]++;
  const effect = revealRiskCard(state, value);
  state.lastCard = value;
  const name = seatText(ring, state.current);
  const recipient = ring[state.current].id;
  state.lastDrawActorId = recipient;
  const events: Record<typeof effect, string> = {
    draw: `${name}抽到 ${value} 点。`, protected: `${name}撞点，消耗一张保护卡。`,
    busted: `${name}撞到重复的 ${value} 点，本轮出局。`,
    shield: `${name}获得保护卡。`, 'shield-repeat': `${name}弃掉重复的保护卡。`,
    special: typeof value === 'string'
      ? `${name}抽到${riskSpecials[value]}卡。${state.pending ? '' : '没有可选目标。'}` : '',
  };
  state.event = events[effect];
  notify(state, recipient, effect, value === 'shield' ? undefined : value);
}

function useTarget(state: State, type: TargetCard, index: number, ring: readonly GameSeat[]) {
  state.event = `${seatText(ring, state.current)}对${seatText(ring, index)}使用${riskSpecials[type]}卡。`;
  targetRiskSeat(state, type, index, announceBank(state, ring));
  if (type !== 'settle') notify(state, ring[state.current].id, type === 'bomb' ? 'bombed' : 'frozen', undefined, ring[index].id);
}

export const riskModule = defineGame<State, Move>(riskGame, {
  automation: {
    decision(state, seats) {
      if (state.winner === null) return { actorId: ordered(seats)[state.current].id, seconds: riskDecisionSeconds };
    },
    choose(view, _actor, context, reason): JsonValue {
      if (reason === 'timeout') return { type: 'timeout' };
      return chooseRiskMove(view.details as unknown as RiskTable, view.actions, context.random);
    },
  },
  parseState: (state) => stateSchema.parse(state),
  parseMove: (move) => {
    const parsed = moveSchema.safeParse(move);
    return parsed.success ? parsed.data : undefined;
  },
  setup({ seats, random }) {
    return makeRound(seats.map(() => 0), 1, Math.floor(random() * seats.length), random, '首圈每人先抽一张牌。');
  },
  applyMove(state, move, actor, { seats, random, automatic }) {
    const ring = ordered(seats);
    if (state.winner !== null || ring[state.current]?.id !== actor.id) return { ok: false };
    if (move.type === 'timeout' && automatic !== 'timeout') return { ok: false };
    if (state.pending) {
      if (move.type === 'target') {
        const index = ring.findIndex(({ id }) => id === move.playerId);
        if (!availableTargets(state, state.pending).includes(index)) return { ok: false };
        useTarget(state, state.pending, index, ring);
      } else if (move.type === 'timeout') {
        state.event = '选择目标超时，特殊牌已弃置。';
        state.pending = null;
      }
      else return { ok: false };
    } else if (move.type === 'draw' || (move.type === 'timeout' && firstCircle(state))) {
      draw(state, ring);
      if (state.pending) return { ok: true, state };
    } else if ((move.type === 'settle' || move.type === 'timeout') && !firstCircle(state)) {
      bankRiskSeat(state, state.current, move.type === 'settle' ? 'settled' : 'timed-settlement', announceBank(state, ring));
    } else return { ok: false };
    return { ok: true, state: next(state, ring, random) };
  },
  viewerState(state, actor, seats) {
    const ring = ordered(seats);
    const actorId = ring[state.current].id;
    const opening = firstCircle(state);
    const actions: MatchAction[] = [];
    if (state.winner === null && actor.id === actorId) {
      if (state.pending) {
        for (const index of availableTargets(state, state.pending)) {
          const id = ring[index].id;
          actions.push({ id: `target:${id}`, label: `选择${seatText(ring, index)}`, move: { type: 'target', playerId: id } });
        }
      } else {
        actions.push({ id: 'draw', label: '抽一张', move: { type: 'draw' } });
        if (!opening) actions.push({ id: 'settle', label: '结算', move: { type: 'settle' } });
      }
    }
    const details: RiskTable = {
      round: state.round, opening, actorId, roundStarterId: ring[state.start]?.id, remaining: state.deck.length,
      revealed: state.revealed, lastCard: state.lastCard, lastDrawActorId: state.lastDrawActorId,
      pending: state.pending, winnerId: state.winner === null ? null : ring[state.winner].id, event: state.event,
      seats: state.players.map((player, index) => ({
        id: ring[index].id, numbers: player.numbers, frozen: player.frozen, shield: player.shield, score: player.score, opened: player.opened,
        roundPoints: player.roundPoints, status: player.status, potential: basePoints(player), bonus: longestRiskRun(player.numbers),
      })),
    };
    return {
      summary: details.winnerId ? `${seatText(ring, state.winner!)}获胜。` : actor.id === actorId ? '轮到你行动。' : `等待${seatText(ring, state.current)}行动。`,
      actions, details: { ...details, seats: details.seats.map((seat) => ({ ...seat })) },
      notices: state.notices?.filter(({ recipient }) => recipient === undefined || recipient === actor.id)
        .map(({ id, kind, value, actorId, targetId }) => ({ id, kind,
          ...(value === undefined ? {} : { value }),
          ...(actorId === undefined ? {} : { actorId }),
          ...(targetId === undefined ? {} : { targetId }),
        })),
    };
  },
  getResult(state, seats) {
    if (state.winner === null) return null;
    const winnerId = ordered(seats)[state.winner].id;
    return seats.map(({ id }) => ({ playerId: id, outcome: id === winnerId ? 'win' : 'loss' }));
  },
});

export const legacyRiskModule = { ...riskModule, summary: legacyRiskGame };
