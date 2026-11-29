import assert from 'node:assert/strict';
import { test } from 'node:test';
import { longestRiskRun, riskModule } from '../src/server/risk-300.ts';
import type { AutomationReason } from '../src/server/game-module.ts';
import type { JsonValue } from '../src/shared/platform.ts';
import type { RiskCard, RiskTable } from '../src/shared/risk-300.ts';

const seats = [{ id: 'a', seat: 2 }, { id: 'b', seat: 5 }, { id: 'c', seat: 7 }];
const context = { seats, now: 0, random: () => 0, options: {} };
type PlayerFixture = {
  numbers: number[]; shield: boolean; frozen: boolean; opened: boolean; score: number; roundPoints: number;
  status: 'active' | 'banked' | 'busted';
};
type StateFixture = {
  round: number; start: number; current: number; players: PlayerFixture[]; deck: RiskCard[];
  pending: 'bomb' | 'freeze' | 'settle' | null; winner: number | null; lastCard: RiskCard | null; event: string;
};

function round(cards: RiskCard[], players: Partial<PlayerFixture>[] = [{}, {}, {}]): StateFixture {
  return {
    round: 1, start: 0, current: 0, deck: [...cards].reverse(), winner: null, pending: null, lastCard: null, event: '',
    players: players.map((player) => ({
      numbers: [], shield: false, frozen: false, opened: false, score: 0, roundPoints: 0, status: 'active', ...player,
    })),
  };
}

function apply(state: StateFixture, move: JsonValue, automatic?: AutomationReason) {
  const output = riskModule.move(state, move, seats[state.current], { ...context, automatic });
  assert.equal(output.ok, true);
  return output.state as StateFixture;
}

function view(state: StateFixture, viewer = 0) {
  return riskModule.view(state, seats[viewer], seats);
}

test('the 94-card deck has the exact distribution and opens in occupied seat order without leaking the deck', () => {
  const initial = riskModule.setup(context) as StateFixture;
  assert.equal(initial.deck.length, 94);
  for (let value = 1; value <= 12; value++) assert.equal(initial.deck.filter((card) => card === value).length, value);
  for (const value of ['bomb', 'freeze', 'settle', 'shield']) assert.equal(initial.deck.filter((card) => card === value).length, 4);
  assert.ok(!Object.hasOwn(view(initial).details as object, 'deck'));
  let state = round([3, 4, 6, 8]);
  for (const current of [0, 1, 2]) {
    assert.equal(state.current, current);
    assert.deepEqual(view(state, current).actions.map(({ id }) => id), ['draw']);
    state = apply(state, { type: 'draw' });
  }
  assert.deepEqual(view(state).actions.map(({ id }) => id), ['draw', 'settle']);
  assert.deepEqual((view(state).details as unknown as RiskTable).seats.map(({ numbers }) => numbers), [[3], [4], [6]]);
});

test('protection is consumed by a repeated draw, cannot stack and leaves the old point card intact', () => {
  const opened = { opened: true };
  let state = round([6, 6, 'shield', 4], [
    { ...opened, numbers: [6], shield: true }, { ...opened, numbers: [6] }, { ...opened, shield: true },
  ]);
  state = apply(state, { type: 'draw' });
  assert.deepEqual(state.players[0].numbers, [6]);
  assert.equal(state.players[0].shield, false);
  state = apply(state, { type: 'draw' });
  assert.equal(state.players[1].status, 'busted');
  assert.deepEqual(state.players[1].numbers, []);
  state = apply(state, { type: 'draw' });
  assert.equal(state.players[2].shield, true);
  assert.match(state.event, /重复/);
});

test('settlement counts only the longest eligible run and one extra maximum for retained protection', () => {
  assert.equal(longestRiskRun([1, 2, 3, 6, 7, 8, 9]), 4);
  assert.equal(longestRiskRun([1, 1, 2]), 0);
  assert.equal(longestRiskRun(Array.from({ length: 12 }, (_, index) => index + 1)), 12);
  const state = round([5, 6], [
    { opened: true, numbers: [1, 2, 3, 6, 7, 8, 9], shield: true }, { opened: true }, { opened: true },
  ]);
  const points = 1 + 2 + 3 + 6 + 7 + 8 + 9 + 9;
  assert.equal(apply(state, { type: 'settle' }).players[0].score, points + 4);
  assert.equal(apply(state, { type: 'timeout' }, 'timeout').players[0].score, points);
  assert.deepEqual(riskModule.move(state, { type: 'timeout' }, seats[0], context), { ok: false });
});

test('freeze waits until a free action, bomb leaves its target in play, and forced settlement does not count runs', () => {
  let state = round(['freeze', 3, 4, 'bomb', 'settle', 6], [{}, { numbers: [8], shield: true }, { numbers: [6, 7, 8] }]);
  state = apply(state, { type: 'draw' });
  assert.equal(state.pending, 'freeze');
  assert.equal(riskModule.automation?.decision(state, seats)?.seconds, 30);
  assert.deepEqual(riskModule.move(state, { type: 'target', playerId: seats[0].id }, seats[0], context), { ok: false });
  state = apply(state, { type: 'target', playerId: seats[1].id });
  assert.equal(state.current, 1);
  state = apply(state, { type: 'draw' });
  assert.equal(state.players[1].frozen, true);
  state = apply(state, { type: 'draw' });
  state = apply(state, { type: 'draw' });
  state = apply(state, { type: 'target', playerId: seats[1].id });
  assert.equal(state.current, 2);
  assert.equal(state.players[1].status, 'active');
  assert.equal(state.players[1].frozen, false);
  assert.equal(state.players[1].shield, false);
  assert.deepEqual(state.players[1].numbers, []);
  state.players[0].numbers = [4, 5, 6];
  state = apply(state, { type: 'draw' });
  state = apply(state, { type: 'target', playerId: seats[0].id });
  assert.equal(state.players[0].score, 15);
  assert.equal(state.players[0].status, 'banked');
});

test('the final card resolves before clockwise banking and the first score reaching 300 ends immediately', () => {
  const raw = round(['bomb'], [
    { opened: true, numbers: [5], score: 295 }, { opened: true, numbers: [12], score: 299 }, { opened: true, score: 1 },
  ]);
  let state = apply(raw, { type: 'draw' });
  assert.equal(state.winner, null);
  assert.equal(state.pending, 'bomb');
  state = apply(state, { type: 'target', playerId: seats[1].id });
  assert.equal(state.winner, 0);
  assert.deepEqual(state.players.map(({ score }) => score), [300, 299, 1]);
  assert.equal((riskModule.result(state, seats) ?? [])[0].outcome, 'win');
  assert.equal(riskModule.automation?.decision(state, seats), undefined);
  const renewed = apply(round([1], [{ opened: true }, { opened: true }, { opened: true }]), { type: 'draw' });
  assert.equal(renewed.round, 2);
  assert.equal(renewed.start, 1);
  assert.equal(renewed.current, 1);
  assert.equal(renewed.deck.length, 94);
  assert.deepEqual(renewed.players.map(({ score }) => score), [1, 0, 0]);
});
