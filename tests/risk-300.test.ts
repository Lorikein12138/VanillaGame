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
  revealed?: number[];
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
  assert.deepEqual(view(state).notices?.map(({ actorId, kind, value }) => [actorId, kind, value]),
    [['a', 'draw', 3], ['b', 'draw', 4], ['c', 'draw', 6]]);
  assert.deepEqual(view(state, 1).notices, view(state).notices);
  assert.equal((view(state).details as unknown as RiskTable).lastDrawActorId, 'c');
});

test('protection is consumed by a repeated draw, cannot stack and leaves the old point card intact', () => {
  const opened = { opened: true };
  let state = round([6, 6, 'shield', 4], [
    { ...opened, numbers: [6], shield: true }, { ...opened, numbers: [6] }, { ...opened, shield: true },
  ]);
  state = apply(state, { type: 'draw' });
  assert.deepEqual(state.players[0].numbers, [6]);
  assert.equal(state.players[0].shield, false);
  assert.deepEqual(view(state).notices, [{ id: 1, kind: 'protected', value: 6, actorId: 'a' }]);
  assert.deepEqual(view(state, 1).notices, view(state).notices);
  state = apply(state, { type: 'draw' });
  assert.equal(state.players[1].status, 'busted');
  assert.deepEqual(state.players[1].numbers, []);
  assert.deepEqual(view(state, 1).notices?.at(-1), { id: 2, kind: 'busted', value: 6, actorId: 'b' });
  state = apply(state, { type: 'draw' });
  assert.equal(state.players[2].shield, true);
  assert.match(state.event, /重复/);
  assert.equal(view(state, 2).notices?.at(-1)?.kind, 'shield-repeat');
});

test('settlement counts only the longest eligible run and one extra maximum for retained protection', () => {
  assert.equal(longestRiskRun([1, 2, 3, 6, 7, 8, 9]), 4);
  assert.equal(longestRiskRun([1, 1, 2]), 0);
  assert.equal(longestRiskRun(Array.from({ length: 12 }, (_, index) => index + 1)), 12);
  const state = round([5, 6], [
    { opened: true, numbers: [1, 2, 3, 6, 7, 8, 9], shield: true }, { opened: true }, { opened: true },
  ]);
  const points = 1 + 2 + 3 + 6 + 7 + 8 + 9 + 9;
  const settled = apply(state, { type: 'settle' });
  assert.equal(settled.players[0].score, points + 4);
  assert.deepEqual(view(settled).notices, [{ id: 1, kind: 'settled', value: points + 4, actorId: 'a' }]);
  const timedOut = apply(state, { type: 'timeout' }, 'timeout');
  assert.equal(timedOut.players[0].score, points);
  assert.deepEqual(view(timedOut).notices, [{ id: 1, kind: 'timed-settlement', value: points, actorId: 'a' }]);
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
  assert.deepEqual(view(state, 1).notices, [{ id: 1, kind: 'special', value: 'freeze', actorId: 'a' },
    { id: 2, kind: 'frozen', actorId: 'a', targetId: 'b' }]);
  assert.equal((view(state).details as unknown as RiskTable).lastDrawActorId, 'a');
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
  assert.equal(view(state, 1).notices?.at(-1)?.kind, 'bombed');
  state.players[0].numbers = [4, 5, 6];
  state = apply(state, { type: 'draw' });
  state = apply(state, { type: 'target', playerId: seats[0].id });
  assert.equal(state.players[0].score, 15);
  assert.equal(state.players[0].status, 'banked');
  assert.deepEqual(view(state).notices?.at(-1), { id: 8, kind: 'forced-settlement', value: 15, actorId: 'c', targetId: 'a' });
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
  assert.equal((view(renewed).details as unknown as RiskTable).lastDrawActorId, undefined);
  assert.deepEqual(view(renewed).notices?.filter(({ actorId }) => actorId === 'a'), [
    { id: 1, kind: 'draw', value: 1, actorId: 'a' }, { id: 2, kind: 'deck-settlement', value: 1, actorId: 'a' },
  ]);
  assert.equal(view(apply(renewed, { type: 'draw' }), 1).notices?.at(-1)?.id, 5);
});

test('automated targets challenge the threatening leader and avoid granting a winning settlement', () => {
  const players = [
    { opened: true },
    { opened: true, numbers: [8, 9, 10], score: 275, shield: true },
    { opened: true, numbers: [2, 3, 4], score: 14 },
  ];
  for (const [card, expected] of [['bomb', 'b'], ['freeze', 'b'], ['settle', 'c']] as const) {
    const state = apply(round([card, 12], players), { type: 'draw' });
    const move = riskModule.automation!.choose(view(state), seats[0], context, 'bot');
    assert.deepEqual(move, { type: 'target', playerId: expected });
  }
});

test('older recipient-only events retain their original audience', () => {
  const state = { ...round([2, 3]), notices: [{ id: 9, recipient: 'a', kind: 'draw', value: 1 }] };
  assert.deepEqual(view(state).notices, [{ id: 9, kind: 'draw', value: 1 }]);
  assert.deepEqual(view(state, 1).notices, []);
  const next = apply(state, { type: 'draw' });
  assert.deepEqual(view(next, 1).notices, [{ id: 10, kind: 'draw', value: 2, actorId: 'a' }]);
});

test('new rounds count each public draw once, and hidden cards cannot influence the same public decision', () => {
  const front: RiskCard[] = [5, 'shield', 9, 'bomb', 5, 9, 'shield', 'shield', 'freeze', 'settle', 3];
  let state = riskModule.setup(context) as StateFixture;
  for (const card of front) state.deck.splice(state.deck.indexOf(card), 1);
  state.deck.push(...[...front].reverse());
  const gameView = () => view(state, state.current);
  const publicTable = () => gameView().details as unknown as RiskTable;
  assert.equal(publicTable().roundStarterId, 'a');
  assert.deepEqual(publicTable().revealed, Array(16).fill(0));
  const counts = Array<number>(16).fill(0);
  const specials = ['bomb', 'freeze', 'settle', 'shield'];
  for (const card of front) {
    const before = gameView();
    const reversed = view({ ...state, deck: [...state.deck].reverse() }, state.current);
    assert.deepEqual(reversed, before);
    const actor = seats[state.current];
    assert.deepEqual(riskModule.automation!.choose(before, actor, context, 'bot'),
      riskModule.automation!.choose(reversed, actor, context, 'bot'));

    state = apply(state, { type: 'draw' });
    counts[typeof card === 'number' ? card - 1 : 12 + specials.indexOf(card)]++;
    assert.deepEqual(publicTable().revealed, counts);
    assert.equal(counts.reduce((total, n) => total + n, publicTable().remaining), 94);
    if (state.pending) {
      state = state.pending === 'freeze' ? apply(state, { type: 'timeout' }, 'timeout')
        : apply(state, gameView().actions[0].move);
      assert.deepEqual(publicTable().revealed, counts);
    }
  }
  const legacy = { ...state };
  delete legacy.revealed;
  const originalLegacy = view(legacy, legacy.current);
  const differentDeck = view({ ...legacy, deck: legacy.deck.map(() => 'bomb') }, legacy.current);
  assert.deepEqual(originalLegacy, differentDeck);
  assert.deepEqual(riskModule.automation!.choose(originalLegacy, seats[legacy.current], context, 'disconnected'),
    riskModule.automation!.choose(differentDeck, seats[legacy.current], context, 'disconnected'));
  assert.deepEqual(riskModule.automation!.choose(gameView(), seats[state.current], context, 'timeout'), { type: 'timeout' });
  const last = apply({ ...legacy, deck: [12] }, { type: 'draw' });
  assert.equal(last.round, legacy.round + 1);
  assert.deepEqual((view(last).details as unknown as RiskTable).revealed, Array(16).fill(0));
});
