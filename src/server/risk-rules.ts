import { riskGoal } from '../shared/risk-300.ts';
import type { RiskCard, RiskSpecial } from '../shared/risk-300.ts';

export type TargetCard = Exclude<RiskSpecial, 'shield'>;
export type Settlement = 'settled' | 'timed-settlement' | 'deck-settlement' | 'forced-settlement';
type DrawEffect = 'draw' | 'protected' | 'busted' | 'shield' | 'shield-repeat' | 'special';

export interface RiskPlayer {
  numbers: number[];
  shield: boolean;
  frozen: boolean;
  opened: boolean;
  score: number;
  roundPoints: number;
  status: 'active' | 'banked' | 'busted';
}

export interface RiskRound {
  current: number;
  players: RiskPlayer[];
  pending: TargetCard | null;
  winner: number | null;
}

export const riskCards: readonly RiskCard[] = [
  ...Array.from({ length: 12 }, (_, index) => index + 1), 'bomb', 'freeze', 'settle', 'shield',
];
export const riskCopies = riskCards.map((card) => typeof card === 'number' ? card : 4);
export const riskDeck = riskCards.flatMap((card, index) => Array<RiskCard>(riskCopies[index]).fill(card));

export function riskCardIndex(card: RiskCard) {
  return typeof card === 'number' ? card - 1 : riskCards.indexOf(card);
}

export function longestRiskRun(numbers: readonly number[]) {
  let longest = 0;
  let run = 0;
  // Rule hands contain each point value at most once.
  const values = new Set(numbers);
  for (let value = 1; value <= 12; value++) {
    run = values.has(value) ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  return longest >= 3 ? longest : 0;
}

export function basePoints(player: Pick<RiskPlayer, 'numbers' | 'shield'>) {
  const highest = Math.max(0, ...player.numbers);
  return player.numbers.reduce((sum, value) => sum + value, 0) + (player.shield ? highest : 0);
}

export const firstCircle = (state: RiskRound) => state.players.some((player) => !player.opened);

export function availableTargets(state: RiskRound, type: TargetCard) {
  return state.players.flatMap((player, index) => {
    if (index === state.current || player.status !== 'active') return [];
    if (type === 'freeze') return player.frozen ? [] : [index];
    return player.numbers.length || (type === 'bomb' && player.shield) ? [index] : [];
  });
}

export function revealRiskCard(state: RiskRound, card: RiskCard): DrawEffect {
  const player = state.players[state.current];
  player.opened = true;
  if (typeof card === 'number') {
    if (!player.numbers.includes(card)) {
      player.numbers.push(card);
      return 'draw';
    }
    if (player.shield) {
      player.shield = false;
      return 'protected';
    }
    player.numbers = [];
    player.frozen = false;
    player.status = 'busted';
    return 'busted';
  }
  if (card === 'shield') {
    const effect = player.shield ? 'shield-repeat' : 'shield';
    player.shield = true;
    return effect;
  }
  if (availableTargets(state, card).length) state.pending = card;
  return 'special';
}

type OnBank = (index: number, reason: Settlement) => void;

export function bankRiskSeat(state: RiskRound, index: number, reason: Settlement, onBank?: OnBank) {
  const player = state.players[index];
  player.roundPoints = basePoints(player) + (reason === 'settled' ? longestRiskRun(player.numbers) : 0);
  player.score += player.roundPoints;
  player.status = 'banked';
  player.frozen = false;
  if (player.score >= riskGoal) state.winner = index;
  onBank?.(index, reason);
}

export function targetRiskSeat(state: RiskRound, type: TargetCard, index: number, onBank?: OnBank) {
  const player = state.players[index];
  if (type === 'bomb') {
    player.numbers = [];
    player.shield = false;
  } else if (type === 'freeze') player.frozen = true;
  else bankRiskSeat(state, index, 'forced-settlement', onBank);
  state.pending = null;
}

// true asks the caller to start the next round. A bounded simulation can stop there.
export function advanceRiskTurn(state: RiskRound, remaining: number, onBank?: OnBank): boolean {
  const size = state.players.length;
  if (!remaining) {
    for (let offset = 0; offset < size && state.winner === null; offset++) {
      const index = (state.current + offset) % size;
      if (state.players[index].status === 'active') bankRiskSeat(state, index, 'deck-settlement', onBank);
    }
  }
  if (state.winner !== null) return false;
  if (state.players.every(({ status }) => status !== 'active')) return true;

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
    return false;
  }
  throw new Error('No player available for the next decision');
}
