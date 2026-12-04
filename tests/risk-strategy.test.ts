import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseRiskMove, longestRiskRun, riskCardIndex } from '../src/server/risk-strategy.ts';
import type { MatchAction } from '../src/shared/platform.ts';
import type { RiskCard, RiskSeat, RiskTable } from '../src/shared/risk-300.ts';

const draw = { id: 'draw', label: '', move: { type: 'draw' } };
const settle = { id: 'settle', label: '', move: { type: 'settle' } };
function targets(...ids: string[]): MatchAction[] {
  return ids.map((id) => ({ id: 'target:' + id, label: '', move: { type: 'target', playerId: id } }));
}
function seat(id: string, numbers: number[], score = 0, shield = false): RiskSeat {
  return { id, numbers, score, shield, opened: true, frozen: false, status: 'active', roundPoints: 0,
    potential: numbers.reduce((a, b) => a + b, 0) + (shield ? Math.max(0, ...numbers) : 0), bonus: longestRiskRun(numbers) };
}
function table(seats: RiskSeat[], unseen: RiskCard[]): RiskTable {
  const revealed = [...Array.from({ length: 12 }, (_, i) => i + 1), 4, 4, 4, 4];
  for (const card of unseen) revealed[riskCardIndex(card)]--;
  return { seats, remaining: unseen.length, revealed, round: 1, actorId: seats[0].id, roundStarterId: seats[0].id,
    opening: false, lastCard: null, pending: null, winnerId: null, event: '' };
}

test('guaranteed win includes the voluntary run bonus and respects forced opening actions', () => {
  const state = table([seat('a', [4, 5, 6], 282), seat('b', [])], [11]);
  assert.equal(chooseRiskMove(state, [draw, settle]), settle.move);
  assert.equal(chooseRiskMove({ ...state, opening: true }, [draw]), draw.move);
});

test('final-card proof considers duplicate, protection, and the lack of a run bonus on automatic settlement', () => {
  const other = seat('b', [12], 288);
  for (const [own, card, expected] of [
    [seat('a', [11], 289), 11, settle], [seat('a', [11], 288), 1, draw],
    [seat('a', [11], 279, true), 11, settle], [seat('a', [7, 8, 9], 273), 1, settle],
  ] as const) assert.equal(chooseRiskMove(table([own, other], [card]), [draw, settle]), expected.move);
});

test('protection can absorb a certain duplicate and still win a later race to 300', () => {
  const own = seat('a', [2], 288, true);
  const opponent = { ...seat('b', []), status: 'banked' as const };
  assert.equal(chooseRiskMove(table([own, opponent], [2, 12]), [draw, settle]), draw.move);
});

test('forced settlement resolves before clockwise final banking and only listed targets may be chosen', () => {
  const state = table([seat('a', [10], 290), seat('b', [9], 291), seat('c', [4]), seat('d', [5])], []);
  state.pending = 'settle';
  const legal = targets('b', 'd');
  assert.equal(chooseRiskMove(state, legal), legal[1].move);
  assert.equal(chooseRiskMove(state, legal.slice(0, 1)), legal[0].move);
});

test('a proven return through a frozen seat replaces the cheaper legacy target', () => {
  const own = seat('a', [8], 292);
  const rival = seat('b', [4, 5, 6], 282);
  const frozen = { ...seat('c', [1]), frozen: true };
  const state: RiskTable = { ...table([own, rival, frozen], [11, 12]), pending: 'settle', remaining: 88, revealed: undefined };
  const actions = targets('b', 'c');
  assert.equal(chooseRiskMove({ ...state, roundStarterId: undefined }, actions), actions[1].move);
  assert.equal(chooseRiskMove(state, actions), actions[0].move);
});

test('without-replacement multiplicities change the optimal decision for the same hand and deck length', () => {
  const seats = [seat('a', [10, 12]), { ...seat('b', []), status: 'banked' as const }];
  assert.equal(chooseRiskMove(table(seats, [10, 10, 10, 11]), [draw, settle]), settle.move);
  assert.equal(chooseRiskMove(table(seats, [10, 11, 11, 11]), [draw, settle]), draw.move);
});

test('legacy public state remains deterministic, cannot mutate caller data, and honors action payloads', () => {
  const state = table([seat('a', [9]), seat('b', [7]), seat('c', [4])], [12, 'shield']);
  delete state.revealed;
  for (const s of state.seats) delete s.opened;
  const snapshot = structuredClone(state);
  const actions = [draw, settle];
  const move = chooseRiskMove(state, actions);
  assert.ok(actions.some((a) => a.move === move));
  assert.equal(chooseRiskMove(state, actions), move);
  assert.deepEqual(state, snapshot);
});
