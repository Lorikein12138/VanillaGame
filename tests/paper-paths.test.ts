import assert from 'node:assert/strict';
import { test } from 'node:test';
import { paperPathsModule as game } from '../src/server/paper-paths.ts';
import type { PaperTable } from '../src/shared/paper-paths.ts';
import type { JsonValue } from '../src/shared/platform.ts';
import { deckIds, paperContext, paperPosition, paperSeats } from './fixtures/paper-paths.ts';
import type { PaperState } from './fixtures/paper-paths.ts';

function play(cardId: string, lane: 'left' | 'right') {
  return { type: 'play', cardId, lane };
}

function move(state: PaperState, input: JsonValue, actor = paperSeats[state.turn], context = paperContext) {
  const changed = game.move(state, input, actor, context);
  assert.ok(changed.ok);
  return changed.state as PaperState;
}

test('the production deck has 60 distinct cards, deals five per seat and opens with two numbers', () => {
  for (const size of [2, 6]) {
    let calls = 0;
    const seats = Array.from({ length: size }, (_, index) => ({ id: String(index), seat: index * 2 + 1 })).reverse();
    const random = () => (++calls === 47 ? 10.5 / 14 : .999);
    const state = game.setup({ ...paperContext, seats, random }) as PaperState;
    const ids = deckIds(state);
    assert.equal(ids.length, 60);
    assert.equal(new Set(ids).size, 60);
    for (const kind of ['block', 'reroute', 'link']) {
      assert.equal(ids.filter((id) => id.endsWith(`-${kind}`)).length, 4);
    }
    assert.equal(state.turn, size - 1);
    assert.deepEqual(state.hands.map((hand) => hand.length), Array(size).fill(5));
    assert.equal(state.draw.length, 58 - size * 5);
    assert.ok(Object.values(state.lanes).every((id) => /-[1-6]-[12]$/.test(id)));
    if (size === 2) {
      assert.ok(state.draw.includes('clay-reroute'));
      assert.ok(calls > 60);
    }
    const view = game.view(state, seats.at(-1)!, seats);
    assert.deepEqual(view.cardPlay?.hand.map(({ id }) => id), state.hands[0]);
  }
});

test('legal actions match both targets, reject wrong owners and malformed input, and enforce one-turn seals', () => {
  const state = paperPosition();
  const original = structuredClone(state);
  const view = game.view(state, paperSeats[0], paperSeats);
  const details = view.details as PaperTable;
  assert.equal(details.currentSeat, 1);
  assert.deepEqual(details.counts, [{ seat: 1, remaining: 5 }, { seat: 2, remaining: 3 }]);
  assert.deepEqual(view.cardPlay?.hand.map(({ targetActions }) => targetActions?.map(({ targetId }) => targetId)), [
    ['left', 'right'], ['right'], undefined, ['left'], undefined,
  ]);
  for (const id of [...state.hands[1], ...state.draw, ...state.recycle]) assert.ok(!JSON.stringify(view).includes(id), id);
  assert.deepEqual(game.view(state, paperSeats[1], paperSeats).actions, []);
  for (const input of [
    { type: 'play', cardId: 'moss-4-1', lane: 'left' },
    { type: 'play', cardId: 'clay-1-2', lane: 'left' },
    { type: 'play', cardId: 'clay-1-1', lane: 'center' },
    { type: 'play', cardId: 'clay-1-1', lane: 'right', extra: true },
    { type: 'draw' }, { type: 'pass' },
  ] as JsonValue[]) assert.deepEqual(game.move(state, input, paperSeats[0], paperContext), { ok: false });
  assert.deepEqual(game.move(state, play('moss-1-1', 'right'), paperSeats[1], paperContext), { ok: false });
  assert.deepEqual(state, original);
  const branch = move(state, play('clay-1-1', 'right'));
  assert.equal(branch.lanes.right, 'clay-1-1');
  assert.equal(new Set(deckIds(branch)).size, 60);

  const sealed = move(state, play('clay-block', 'left'));
  assert.equal(sealed.blocked, 'left');
  assert.deepEqual(game.move(sealed, play('clay-2-1', 'left'), paperSeats[1], paperContext), { ok: false });
  const resealed = move(sealed, play('moss-block', 'right'));
  assert.equal(resealed.blocked, 'right');
  assert.deepEqual(game.move(resealed, play('moss-4-1', 'left'), paperSeats[0], paperContext), { ok: false });
  const after = move(resealed, play('clay-1-1', 'left'));
  assert.equal(after.blocked, null);
  assert.deepEqual(new Set(deckIds(after)), new Set(deckIds(state)));
});

test('legacy matches keep the recorded 52-card deck and turn', () => {
  const state = paperPosition();
  state.draw = state.draw.filter((id) => !id.endsWith('-link') && !id.endsWith('-reroute'));
  assert.equal((game.view(state, paperSeats[0], paperSeats).details as PaperTable).bonusLane, null);
  const after = move(state, play('clay-1-1', 'left'));
  assert.equal(after.turn, 1);
  assert.equal(deckIds(after).length, 52);
  assert.deepEqual(new Set(deckIds(after)), new Set(deckIds(state)));
});

test('reroute changes any open lane to its own color and leaves the other lane unchanged', () => {
  const state = paperPosition({ hands: [['wheat-reroute', 'wheat-3-1'], ['indigo-reroute', 'clay-1-1', 'wheat-4-1']], blocked: 'right' });
  assert.deepEqual(game.move(state, play('wheat-reroute', 'right'), paperSeats[0], paperContext), { ok: false });
  const after = move(state, play('wheat-reroute', 'left'));
  assert.deepEqual(after.lanes, { left: 'wheat-reroute', right: state.lanes.right });
  assert.deepEqual(after.recycle, [state.lanes.left]);
  assert.deepEqual(new Set(deckIds(after)), new Set(deckIds(state)));
  assert.equal(after.blocked, null);
  assert.deepEqual(game.move(after, play('clay-1-1', 'left'), paperSeats[1], paperContext), { ok: false });
  assert.ok(game.move(after, play('wheat-4-1', 'left'), paperSeats[1], paperContext).ok);
  assert.ok(game.move(after, play('indigo-reroute', 'left'), paperSeats[1], paperContext).ok);
});

test('linked moves stay on the other lane and persist until played or explicitly ended', () => {
  const state = paperPosition({ hands: [['clay-link', 'moss-link', 'wheat-reroute', 'clay-3-1'], ['moss-3-1']], passes: 1 });
  for (const input of [play('clay-link', 'right'), { type: 'end-link' }]) {
    assert.deepEqual(game.move(state, input, paperSeats[0], paperContext), { ok: false });
  }
  const pending = move(state, play('clay-link', 'left'));
  assert.equal(pending.turn, 0);
  assert.equal(pending.bonusLane, 'right');
  assert.equal(pending.passes, 0);
  const watch = game.view(pending, paperSeats[1], paperSeats);
  assert.equal((watch.details as PaperTable).bonusLane, 'right');
  assert.deepEqual(watch.actions, []);
  for (const id of pending.hands[0]) assert.ok(!JSON.stringify(watch).includes(id));
  for (const input of [play('wheat-reroute', 'left'), play('clay-3-1', 'right'), { type: 'draw' }, { type: 'pass' }]) {
    assert.deepEqual(game.move(pending, input, paperSeats[0], paperContext), { ok: false });
  }
  const ended = move(pending, { type: 'end-link' });
  assert.equal(ended.turn, 1);
  assert.equal(ended.bonusLane, null);
  assert.equal(ended.passes, 0);
  assert.deepEqual(ended.lanes, pending.lanes);
  const linkedAgain = move(pending, play('moss-link', 'right'));
  assert.equal(linkedAgain.turn, 1);
  assert.equal(linkedAgain.bonusLane, null);
  const rerouted = move(pending, play('wheat-reroute', 'right'));
  assert.equal(rerouted.lanes.right, 'wheat-reroute');
  assert.equal(rerouted.turn, 1);
  assert.equal(rerouted.bonusLane, null);
});

test('links respect seals, hand off with no legal bonus and settle after the last card', () => {
  for (const settings of [
    { hands: [['clay-link', 'wheat-3-1'], ['moss-3-1']] },
    { hands: [['clay-link', 'wheat-reroute'], ['moss-3-1']], blocked: 'right' as const },
  ]) {
    const after = move(paperPosition(settings), play('clay-link', 'left'));
    assert.equal(after.turn, 1);
    assert.equal(after.bonusLane, null);
    assert.equal(after.blocked, null);
  }
  const pending = move(paperPosition({ hands: [['clay-link', 'moss-block', 'wheat-3-1'], ['moss-3-1']] }), play('clay-link', 'left'));
  const sealed = move(pending, play('moss-block', 'right'));
  assert.equal(sealed.blocked, 'right');
  assert.equal(sealed.turn, 1);
  assert.equal(sealed.bonusLane, null);
  const won = move(move(paperPosition({ hands: [['clay-link', 'wheat-reroute'], ['moss-3-1']] }), play('clay-link', 'left')), play('wheat-reroute', 'right'));
  assert.equal(won.lanes.right, 'wheat-reroute');
  assert.equal(won.bonusLane, null);
  assert.deepEqual(won.finish, { seats: [0] });
  const immediate = move(paperPosition({ hands: [['clay-link'], ['moss-3-1']] }), play('clay-link', 'left'));
  assert.equal(immediate.bonusLane, null);
  assert.deepEqual(immediate.finish, { seats: [0] });
});

test('a forced draw replenishes from covered cards and consumes the turn even if the drawn card fits', () => {
  const state = paperPosition({ hands: [['wheat-6-1'], ['indigo-1-1']], draw: [], recycle: ['clay-3-1', 'clay-2-1'], blocked: 'right', passes: 1 });
  const view = game.view(state, paperSeats[0], paperSeats);
  assert.deepEqual(view.actions.map(({ move }) => move), [{ type: 'draw' }]);
  assert.equal((view.details as PaperTable).drawCount, 2);
  assert.deepEqual(game.move(state, { type: 'pass' }, paperSeats[0], paperContext), { ok: false });
  const after = move(state, { type: 'draw' });
  assert.deepEqual(after.hands[0], ['wheat-6-1', 'clay-3-1']);
  assert.deepEqual(after.draw, ['clay-2-1']);
  assert.deepEqual(after.recycle, []);
  assert.deepEqual(after.lanes, state.lanes);
  assert.equal(after.blocked, null);
  assert.equal(after.turn, 1);
  assert.equal(after.passes, 0);
  assert.deepEqual(new Set(deckIds(after)), new Set(deckIds(state)));
});

test('a seat follows the next higher occupied seat, and the final card immediately settles the match', () => {
  const seats = [{ id: 'seven', seat: 7 }, { id: 'one', seat: 1 }, { id: 'four', seat: 4 }];
  const state = paperPosition({ hands: [['clay-3-1'], ['clay-1-1', 'wheat-1-1'], ['moss-3-1']], turn: 1 });
  const context = { ...paperContext, seats };
  const after = move(state, play('clay-1-1', 'left'), seats[2], context);
  assert.equal(after.turn, 2);
  const finished = move(after, play('moss-3-1', 'right'), seats[0], context);
  assert.deepEqual(game.result(finished, seats), [
    { playerId: 'one', outcome: 'loss' }, { playerId: 'four', outcome: 'loss' }, { playerId: 'seven', outcome: 'win' },
  ]);
  assert.deepEqual(game.view(finished, seats[2], seats).actions, []);
  assert.equal(game.view(finished, seats[2], seats).cardPlay?.hand[0].targetActions, undefined);
});

test('a seal cannot create a false stalemate and real stalemates settle by fewest cards', () => {
  const sealed = paperPosition({
    hands: [['clay-2-1'], ['wheat-6-1']], lanes: { left: 'clay-block', right: 'moss-1-2' }, blocked: 'left', draw: [],
  });
  const after = move(move(sealed, { type: 'pass' }), { type: 'pass' });
  assert.equal(after.turn, 0);
  assert.equal(after.passes, 0);
  assert.equal(after.finish, null);
  assert.deepEqual(game.view(after, paperSeats[0], paperSeats).actions[0].move, play('clay-2-1', 'left'));
  for (const tie of [false, true]) {
    const state = paperPosition({
      hands: [['indigo-6-1'], tie ? ['wheat-6-1'] : ['wheat-6-1', 'wheat-5-1']], draw: [],
    });
    const last = move(move(state, { type: 'pass' }), { type: 'pass' });
    assert.deepEqual(game.result(last, paperSeats), [
      { playerId: 'one', outcome: tie ? 'draw' : 'win' }, { playerId: 'two', outcome: tie ? 'draw' : 'loss' },
    ]);
  }
});
