import type { JsonValue, MatchAction } from '../shared/platform.ts';
import { riskGoal } from '../shared/risk-300.ts';
import type { RiskSeat, RiskTable } from '../shared/risk-300.ts';
import {
  advanceRiskTurn, availableTargets, bankRiskSeat, basePoints, firstCircle, longestRiskRun, revealRiskCard,
  riskCardIndex, riskCards, riskCopies, riskDeck, targetRiskSeat,
} from './risk-rules.ts';
import type { RiskPlayer, RiskRound } from './risk-rules.ts';

export { longestRiskRun, riskCardIndex } from './risk-rules.ts';

function publicCardPool(table: RiskTable) {
  if (!Number.isInteger(table.remaining) || table.remaining < 0 || table.remaining > riskDeck.length) return;
  const visible = riskCards.map(() => 0);
  for (const seat of table.seats) {
    for (const number of seat.numbers) visible[riskCardIndex(number)]++;
    if (seat.shield) visible[riskCardIndex('shield')]++;
  }
  if (table.pending) visible[riskCardIndex(table.pending)]++;
  if (visible.some((n, index) => n > riskCopies[index])) return;

  const seen = table.revealed;
  // A consistent count includes every physical face-up card and every discard revealed this round.
  if (seen?.length === riskCards.length && seen.every((n, i) => Number.isInteger(n) && n >= visible[i] && n <= riskCopies[i])
    && seen.reduce((total, n) => total + n, table.remaining) === riskDeck.length) {
    return { counts: riskCopies.map((n, i) => n - seen[i]), total: table.remaining, exact: true };
  }

  // Older rounds have unknown discards. The combined pool gives a one-draw
  // prior, but is not used to prove anything about the hidden deck contents.
  const counts = riskCopies.map((n, i) => n - visible[i]);
  const total = counts.reduce((a, b) => a + b, 0);
  if (total >= table.remaining) return { counts, total, exact: false };
}

function legacyChoice(table: RiskTable, actions: readonly MatchAction[], own: RiskSeat, random: () => number) {
  if (table.pending) {
    const threat = (seat: RiskSeat) => {
      const projected = seat.score + seat.potential + seat.bonus;
      return projected + (projected >= riskGoal ? riskGoal : 0);
    };
    const stopCost = (seat: RiskSeat) => seat.bonus + seat.numbers.length * 2 + Number(seat.shield) * 2 - seat.potential;
    const handRisk = (seat: RiskSeat) => seat.potential + seat.bonus + Number(seat.shield) * 4;
    const targets = table.seats.flatMap((seat) => {
      const action = actions.find(({ id }) => id === 'target:' + seat.id);
      return action ? [{ seat, action }] : [];
    }).sort(({ seat: a }, { seat: b }) => {
      if (table.pending === 'settle') {
        return Number(a.score + a.potential >= riskGoal) - Number(b.score + b.potential >= riskGoal)
          || stopCost(b) - stopCost(a) || threat(b) - threat(a);
      }
      return threat(b) - threat(a) + handRisk(b) - handRisk(a);
    });
    return targets[0]?.action ?? actions[0];
  }

  const threshold = own.shield ? 39 : Math.round(19 + random() * 8);
  const worth = own.potential + own.bonus;
  const shouldStop = worth + own.score >= riskGoal || worth >= threshold || (own.bonus >= 3 && worth >= threshold - 6);
  return actions.find(({ id }) => id === (shouldStop ? 'settle' : 'draw')) ?? actions[0];
}

function copyPlayer(seat: RiskSeat): RiskPlayer {
  return { ...seat, numbers: [...seat.numbers], opened: seat.opened ?? false };
}

function immediateWorth(player: RiskPlayer) {
  return player.status === 'active' ? basePoints(player) + longestRiskRun(player.numbers) : 0;
}

function preferDraw(table: RiskTable, hero: number, pool: NonNullable<ReturnType<typeof publicCardPool>>) {
  const own = table.seats[hero];
  const worth = own.potential + own.bonus;
  let weightedGain = 0;
  for (const [index, card] of riskCards.entries()) {
    const count = pool.counts[index];
    if (!count || (typeof card === 'string' && card !== 'shield')) continue;
    const player = copyPlayer(own);
    revealRiskCard({ current: 0, players: [player], pending: null, winner: null }, card);
    weightedGain += count * (immediateWorth(player) - worth);
  }

  const rivals = table.seats.filter((seat) => seat !== own && seat.status === 'active').length;
  const bombChance = pool.counts[riskCardIndex('bomb')] / pool.total;
  const exposureCost = 0.5 * worth * (1 - (1 - bombChance) ** rivals);
  return weightedGain / pool.total > exposureCost;
}

type Bounds = readonly [lower: number, upper: number];
type ProofMove = { type: 'draw' | 'settle' } | { type: 'target'; index: number };
const unknown: Bounds = [0, 1];
const proofBudget = 768;
const proofDepth = 8;
const exactDeckLimit = 3;

function proveChoice(table: RiskTable, hero: number, actions: readonly MatchAction[], fallback: MatchAction, exactCounts?: number[]) {
  if (!table.roundStarterId || table.seats.some(({ opened }) => opened === undefined)) return fallback;

  const root: RiskRound = { current: hero, players: table.seats.map(copyPlayer), pending: table.pending, winner: null };
  const cache = new Map<string, Bounds>();
  let remainingWork = proofBudget;

  function afterMove(board: RiskRound, remaining: number, counts: number[] | undefined, depth: number): Bounds {
    if (!board.pending && advanceRiskTurn(board, remaining)) return unknown;
    return visit(board, remaining, counts, depth - 1);
  }

  function apply(board: RiskRound, move: ProofMove, remaining: number, counts: number[] | undefined, depth: number): Bounds {
    if (depth <= 0 || remainingWork <= 0) return unknown;
    if (move.type === 'draw') {
      if (!counts || !remaining || remaining > exactDeckLimit) return unknown;
      let lower = 0;
      let upper = 0;
      for (const [index, card] of riskCards.entries()) {
        const frequency = counts[index];
        if (!frequency) continue;
        if (remainingWork <= 0) {
          upper += frequency;
          continue;
        }
        remainingWork--;
        const next = clone(board);
        const rest = [...counts];
        rest[index]--;
        revealRiskCard(next, card);
        const bounds = afterMove(next, remaining - 1, rest, depth);
        lower += bounds[0] * frequency;
        upper += bounds[1] * frequency;
      }
      return [lower / remaining, upper / remaining];
    }

    remainingWork--;
    const next = clone(board);
    if (move.type === 'target' && next.pending) targetRiskSeat(next, next.pending, move.index);
    else if (move.type === 'settle') bankRiskSeat(next, next.current, 'settled');
    else return unknown;
    return afterMove(next, remaining, counts, depth);
  }

  function clone(board: RiskRound): RiskRound {
    return { ...board, players: board.players.map((player) => ({ ...player, numbers: [...player.numbers] })) };
  }

  function visit(board: RiskRound, remaining: number, counts: number[] | undefined, depth: number): Bounds {
    if (board.winner !== null) return board.winner === hero ? [1, 1] : [0, 0];
    if (depth <= 0 || remainingWork <= 0) return unknown;

    const actor = board.players[board.current];
    const opening = firstCircle(board);
    const ours = board.current === hero;
    if (ours && !board.pending && !opening && actor.score + immediateWorth(actor) >= riskGoal) return [1, 1];
    const key = JSON.stringify([depth, remaining, counts, board.current, board.pending,
      board.players.map(({ score, status, opened, frozen, shield, numbers }) => [score, status, opened, frozen, shield, numbers])]);
    const known = cache.get(key);
    if (known) return known;

    const moves: ProofMove[] = board.pending
      ? availableTargets(board, board.pending).map((index) => ({ type: 'target', index }))
      : opening ? [{ type: 'draw' }] : [{ type: 'settle' }, { type: 'draw' }];
    let lower = ours ? 0 : 1;
    let upper = 0;
    for (const move of moves) {
      const [low, high] = apply(board, move, remaining, counts, depth);
      lower = ours ? Math.max(lower, low) : Math.min(lower, low);
      upper = Math.max(upper, high);
      if (ours ? lower === 1 : lower === 0 && upper === 1) break;
    }
    const bounds: Bounds = [lower, upper];
    cache.set(key, bounds);
    return bounds;
  }

  const candidates = actions.map((action) => {
    const move: ProofMove = action.id.startsWith('target:')
      ? { type: 'target', index: table.seats.findIndex(({ id }) => 'target:' + id === action.id) }
      : { type: action.id === 'settle' ? 'settle' : 'draw' };
    const bounds = move.type === 'target' && (move.index < 0 || !root.pending || !availableTargets(root, root.pending).includes(move.index))
      ? unknown : apply(root, move, table.remaining, exactCounts, proofDepth);
    return { action, bounds };
  });
  const preferred = candidates.find(({ action }) => action === fallback)!;
  // Keep the fallback if its guarantee is already tied, even when multiple
  // candidates are proven to be optimal.
  return candidates.find(({ action, bounds: [lower] }) => action !== fallback && lower > preferred.bounds[0]
    && candidates.every((other) => other.action === action || lower >= other.bounds[1]))?.action ?? fallback;
}

let proofErrors = 0;

export function chooseRiskMove(table: RiskTable, actions: readonly MatchAction[], random: () => number = () => 0.5): JsonValue {
  if (!actions.length) throw new Error('Risk strategy requires a legal action');
  if (actions.length === 1) return actions[0].move;
  const hero = table.seats.findIndex((seat) => seat.id === table.actorId);
  if (hero < 0) return actions[0].move;

  const own = table.seats[hero];
  const settle = actions.find(({ id }) => id === 'settle');
  const draw = actions.find(({ id }) => id === 'draw');
  if (settle && own.score + own.potential + own.bonus >= riskGoal) return settle.move;
  const pool = publicCardPool(table);
  const fallback = table.seats.length <= 4 && draw && settle && pool?.total
    ? preferDraw(table, hero, pool) ? draw : settle
    : legacyChoice(table, actions, own, random);

  if (!pool || (!table.pending && (table.remaining > exactDeckLimit || !pool.exact))) return fallback.move;
  const canWinThisRound = table.seats.some((seat) => seat.status === 'active'
    && seat.score + seat.potential + seat.bonus + (table.remaining <= exactDeckLimit ? table.remaining * 24 + 12 : 0) >= riskGoal);
  if (!canWinThisRound) return fallback.move;
  try {
    return proveChoice(table, hero, actions, fallback, pool.exact ? pool.counts : undefined).move;
  } catch {
    if (++proofErrors % 256 === 1) process.emitWarning('Risk endgame proof used its legal fallback', { code: 'RISK_ENDGAME_FALLBACK' });
    return fallback.move;
  }
}
