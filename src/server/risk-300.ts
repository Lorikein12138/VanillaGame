import { z } from 'zod';
import { riskDecisionSeconds, riskGame, riskGoal, riskSpecials } from '../shared/risk-300.ts';
import type { RiskCard, RiskTable } from '../shared/risk-300.ts';
import type { JsonValue, MatchAction } from '../shared/platform.ts';
import { defineGame } from './game-module.ts';
import type { GameContext, GameSeat } from './game-module.ts';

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
});
const moveSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('draw') }), z.strictObject({ type: z.literal('settle') }),
  z.strictObject({ type: z.literal('target'), playerId: z.string() }), z.strictObject({ type: z.literal('timeout') }),
]);
type State = z.infer<typeof stateSchema>;
type SeatState = z.infer<typeof seatState>;
type TargetCard = z.infer<typeof targetCard>;
type Move = z.infer<typeof moveSchema>;
type Notice = z.infer<typeof noticeState>;
type Settlement = 'settled' | 'timed-settlement' | 'deck-settlement' | 'forced-settlement';

const deck: readonly RiskCard[] = [
  ...Array.from({ length: 12 }, (_, index) => Array<number>(index + 1).fill(index + 1)).flat(),
  ...Object.keys(riskSpecials).flatMap((key) => Array<keyof typeof riskSpecials>(4).fill(key as keyof typeof riskSpecials)),
];
const ordered = (seats: readonly GameSeat[]) => [...seats].sort((first, second) => first.seat - second.seat);
const seatText = (ring: readonly GameSeat[], index: number) => `${ring[index].seat} 号位`;
const firstCircle = (state: State) => state.players.some((player) => !player.opened);

export function longestRiskRun(numbers: readonly number[]) {
  let longest = 0;
  let run = 0;
  let previous = 0;
  for (const value of [...new Set(numbers)].sort((a, b) => a - b)) {
    run = value === previous + 1 ? run + 1 : 1;
    longest = Math.max(longest, run);
    previous = value;
  }
  return longest >= 3 ? longest : 0;
}

function basePoints(player: SeatState) {
  const highest = Math.max(0, ...player.numbers);
  return player.numbers.reduce((sum, value) => sum + value, 0) + (player.shield ? highest : 0);
}

function makeRound(scores: readonly number[], round: number, start: number, random: () => number, event = ''): State {
  const shuffled = [...deck];
  for (let index = shuffled.length - 1; index > 0; index--) {
    const target = Math.floor(random() * (index + 1));
    [shuffled[index], shuffled[target]] = [shuffled[target], shuffled[index]];
  }
  return {
    round, start, current: start, deck: shuffled, pending: null, winner: null, lastCard: null, event,
    players: scores.map((score) => ({ numbers: [], shield: false, frozen: false, opened: false, score, roundPoints: 0, status: 'active' })),
  };
}

function availableTargets(state: State, type: TargetCard) {
  return state.players.flatMap((player, index) => {
    if (index === state.current || player.status !== 'active') return [];
    if (type === 'freeze') return player.frozen ? [] : [index];
    return player.numbers.length || (type === 'bomb' && player.shield) ? [index] : [];
  });
}

function notify(state: State, actorId: string, kind: Notice['kind'], value?: Notice['value'], targetId?: string) {
  const history = state.notices ?? [];
  state.notices = [...history.slice(1 - noticeHistoryLimit), {
    id: (history.at(-1)?.id ?? 0) + 1, actorId, kind,
    ...(value === undefined ? {} : { value }), ...(targetId === undefined ? {} : { targetId }),
  }];
}

function bank(state: State, index: number, reason: Settlement, ring: readonly GameSeat[]) {
  const player = state.players[index];
  player.roundPoints = basePoints(player) + (reason === 'settled' ? longestRiskRun(player.numbers) : 0);
  player.score += player.roundPoints;
  player.status = 'banked';
  player.frozen = false;
  state.event = `${seatText(ring, index)}结算 ${player.roundPoints} 分。`;
  if (reason === 'forced-settlement') notify(state, ring[state.current].id, reason, player.roundPoints, ring[index].id);
  else notify(state, ring[index].id, reason, player.roundPoints);
  if (player.score >= riskGoal) state.winner = index;
}

function next(state: State, ring: readonly GameSeat[], random: () => number) {
  const size = ring.length;
  if (!state.deck.length) {
    for (let offset = 0; offset < size && state.winner === null; offset++) {
      const index = (state.current + offset) % size;
      if (state.players[index].status === 'active') bank(state, index, 'deck-settlement', ring);
    }
  }
  if (state.winner !== null) return state;
  if (state.players.every(({ status }) => status !== 'active')) {
    const scores = state.players.map(({ score }) => score);
    const points = state.players.map(({ roundPoints }, index) => `${seatText(ring, index)} ${roundPoints} 分`).join('，');
    return {
      ...makeRound(scores, state.round + 1, (state.start + 1) % size, random, `第 ${state.round} 轮结束。${points}。`),
      notices: state.notices,
    };
  }
  const opening = firstCircle(state);
  // A frozen seat loses at most one choice, so another circuit always finds a seat.
  for (let offset = 1; offset <= size * 2; offset++) {
    const index = (state.current + offset) % size;
    const candidate = state.players[index];
    if (candidate.status !== 'active' || (opening && candidate.opened)) continue;
    if (!opening && candidate.frozen) {
      candidate.frozen = false;
      continue;
    }
    state.current = index;
    return state;
  }
  throw new Error('No player available for the next decision');
}

function draw(state: State, ring: readonly GameSeat[]) {
  const player = state.players[state.current];
  const value = state.deck.pop();
  if (value === undefined) throw new Error('A draw decision cannot have an empty deck');
  player.opened = true;
  state.lastCard = value;
  const name = seatText(ring, state.current);
  const recipient = ring[state.current].id;
  state.lastDrawActorId = recipient;
  if (typeof value === 'number') {
    if (!player.numbers.includes(value)) {
      player.numbers.push(value);
      state.event = `${name}抽到 ${value} 点。`;
      notify(state, recipient, 'draw', value);
    } else if (player.shield) {
      player.shield = false;
      state.event = `${name}撞点，消耗一张保护卡。`;
      notify(state, recipient, 'protected', value);
    } else {
      player.numbers = [];
      player.frozen = false;
      player.status = 'busted';
      state.event = `${name}撞到重复的 ${value} 点，本轮出局。`;
      notify(state, recipient, 'busted', value);
    }
  } else if (value === 'shield') {
    state.event = player.shield ? `${name}弃掉重复的保护卡。` : `${name}获得保护卡。`;
    notify(state, recipient, player.shield ? 'shield-repeat' : 'shield');
    player.shield = true;
  } else {
    state.event = `${name}抽到${riskSpecials[value]}卡。`;
    notify(state, recipient, 'special', value);
    if (availableTargets(state, value).length) state.pending = value;
    else state.event += '没有可选目标。';
  }
}

function useTarget(state: State, type: TargetCard, index: number, ring: readonly GameSeat[]) {
  const player = state.players[index];
  state.event = `${seatText(ring, state.current)}对${seatText(ring, index)}使用${riskSpecials[type]}卡。`;
  if (type === 'bomb') {
    player.numbers = [];
    player.shield = false;
    notify(state, ring[state.current].id, 'bombed', undefined, ring[index].id);
  } else if (type === 'freeze') {
    player.frozen = true;
    notify(state, ring[state.current].id, 'frozen', undefined, ring[index].id);
  } else bank(state, index, 'forced-settlement', ring);
}

function chooseAi(table: RiskTable, actions: MatchAction[], actor: GameSeat, random: GameContext['random']): JsonValue {
  const own = table.seats.find(({ id }) => id === actor.id)!;
  if (table.pending) {
    const targets = table.seats.filter(({ id }) => actions.some((action) => action.id === `target:${id}`));
    const threat = (seat: RiskTable['seats'][number]) => {
      const projected = seat.score + seat.potential + seat.bonus;
      return projected + (projected >= riskGoal ? riskGoal : 0);
    };
    const target = [...targets].sort((a, b) => {
      if (table.pending === 'settle') {
        return Number(a.score + a.potential >= riskGoal) - Number(b.score + b.potential >= riskGoal)
          || (b.bonus + b.numbers.length * 2 + Number(b.shield) * 2 - b.potential)
            - (a.bonus + a.numbers.length * 2 + Number(a.shield) * 2 - a.potential)
          || threat(b) - threat(a);
      }
      const handRisk = (seat: RiskTable['seats'][number]) => seat.potential + seat.bonus + Number(seat.shield) * 4;
      return threat(b) - threat(a) + handRisk(b) - handRisk(a);
    })[0];
    return { type: 'target', playerId: target.id };
  }
  const threshold = own.shield ? 39 : Math.round(19 + random() * 8);
  const worth = own.potential + own.bonus;
  const shouldStop = worth + own.score >= riskGoal || worth >= threshold || (own.bonus >= 3 && worth >= threshold - 6);
  return { type: shouldStop && actions.some(({ id }) => id === 'settle') ? 'settle' : 'draw' };
}

export const riskModule = defineGame<State, Move>(riskGame, {
  automation: {
    decision(state, seats) {
      if (state.winner === null) return { actorId: ordered(seats)[state.current].id, seconds: riskDecisionSeconds };
    },
    choose(view, actor, context, reason) {
      if (reason === 'timeout') return { type: 'timeout' };
      return chooseAi(view.details as unknown as RiskTable, view.actions, actor, context.random);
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
      } else if (move.type === 'timeout') state.event = '选择目标超时，特殊牌已弃置。';
      else return { ok: false };
      state.pending = null;
    } else if (move.type === 'draw' || (move.type === 'timeout' && firstCircle(state))) {
      draw(state, ring);
      if (state.pending) return { ok: true, state };
    } else if ((move.type === 'settle' || move.type === 'timeout') && !firstCircle(state)) {
      bank(state, state.current, move.type === 'settle' ? 'settled' : 'timed-settlement', ring);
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
      round: state.round, opening, actorId, remaining: state.deck.length, lastCard: state.lastCard, lastDrawActorId: state.lastDrawActorId,
      pending: state.pending, winnerId: state.winner === null ? null : ring[state.winner].id, event: state.event,
      seats: state.players.map((player, index) => ({
        id: ring[index].id, numbers: player.numbers, frozen: player.frozen, shield: player.shield, score: player.score,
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
