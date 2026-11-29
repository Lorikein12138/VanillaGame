import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { paperPaths } from '../src/shared/paper-paths.ts';
import type { GameSummary, ManagedGame, Result, Results, ResumeAction, RoomView, Session } from '../src/shared/platform.ts';
import { deckIds, paperPosition } from './fixtures/paper-paths.ts';
import type { PaperState } from './fixtures/paper-paths.ts';
import { client, expectError } from './fixtures/room-client.ts';
import { fixtureAdmin, startRoomFixture } from './fixtures/rooms.ts';

async function body<T>(request: Promise<Response>, status = 200): Promise<T> {
  const response = await request;
  const data = await response.json();
  assert.equal(response.status, status, JSON.stringify(data));
  return data as T;
}

const snapshot = (request: Promise<Response>, status = 200) => body<RoomView>(request, status);
const continuation = (room: RoomView, action: ResumeAction) =>
  ({ action, expectedRevision: room.revision, commandId: randomUUID() });
const command = (room: RoomView, move: object) =>
  ({ action: 'move', expectedRevision: room.revision, commandId: randomUUID(), move });

test('the registered game supports enablement, private projection, persisted continuation and both result paths', { timeout: 25_000 }, async (t) => {
  const fixture = await startRoomFixture(false, 'registered');
  t.after(() => {
    fixture.app?.server.closeAllConnections();
    return fixture.close();
  });
  const [admin, owner, friend] = Array.from({ length: 3 }, () => client(fixture.origin));
  const directory = () => body<{ games: GameSummary[] }>(owner.request('/games'));
  const settings = { name: '纸路正式房间', gameId: paperPaths.id, visibility: 'private', capacity: 2 };
  const create = () => owner.request('/rooms', 'POST', settings);
  const account = await owner.guest();
  const guest = await friend.guest();
  await body(admin.request('/auth/login', 'POST', fixtureAdmin));
  assert.deepEqual(await body(admin.request('/admin/games')), { games: [{ ...paperPaths, enabled: false }] });
  assert.deepEqual((await directory()).games, []);
  await expectError(create(), 409, 'GAME_DISABLED');
  assert.deepEqual(await body<{ games: ManagedGame[] }>(admin.request(`/admin/games/${paperPaths.id}`, 'PATCH', { enabled: true })),
    { games: [{ ...paperPaths, enabled: true }] });
  assert.deepEqual((await directory()).games, [paperPaths]);

  await body(admin.request('/admin/settings', 'PATCH', { smtp: {
    enabled: true, host: 'smtp.example.com', port: 587, tls: 'starttls', username: '', sender: 'paper@example.com',
  } }));
  const credentials = { email: 'paper-paths-player@example.com', password: 'paper-paths-account-fixture' };
  await body(owner.request('/auth/register', 'POST', { ...credentials, displayName: '纸路账号' }), 202);
  const verification = new URL(fixture.outbox.at(-1)!.text.split('\n').at(-1)!);
  const token = new URLSearchParams(verification.hash.slice(1)).get('token');
  const upgraded = (await body<Session>(owner.request('/auth/verify-email', 'POST', { token, password: credentials.password }))).player;
  assert.equal(upgraded?.id, account.id);
  assert.equal(upgraded.kind, 'account');

  const publicRoom = await snapshot(owner.request('/rooms', 'POST', { ...settings, visibility: 'public' }), 201);
  assert.equal((await snapshot(friend.request('/match', 'POST', { gameId: paperPaths.id }))).id, publicRoom.id);
  await snapshot(friend.action(publicRoom, { action: 'leave' }));
  await body(owner.action(publicRoom, { action: 'leave' }));

  const room = await snapshot(create(), 201);
  assert.deepEqual(room.game, paperPaths);
  assert.deepEqual(await body(friend.request('/rooms')), { rooms: [] });
  const { code } = await body<{ code: string }>(owner.action(room, { action: 'invite' }));
  await snapshot(friend.request('/rooms/join-invite', 'POST', { code }));
  await snapshot(friend.action(room, { action: 'ready', ready: true }));
  let views = [await snapshot(owner.action(room, { action: 'start' })), await snapshot(friend.room(room))];
  const readState = async () => {
    const { rows: [match] } = await fixture.pool.query<{ state: PaperState }>('SELECT state FROM matches WHERE room_id = $1', [room.id]);
    return match.state;
  };
  const actors = [owner, friend];
  const states = await readState();
  const streams = new AbortController();
  const watch = actors.map((actor) => actor.events(room.id, room.generation, streams.signal));
  async function expectRoomEvents(expected: RoomView[]) {
    const events = await Promise.all(watch.map((stream) => stream.next()));
    assert.deepEqual(events.map(({ value }) => value), expected.map((data) => ({ event: 'room', data })));
  }

  try {
    await expectRoomEvents(views);
    assert.equal(new Set(deckIds(states)).size, 60);
    for (const [index, { match }] of views.entries()) {
      const view = match!.view;
      assert.deepEqual(view.cardPlay?.hand.map(({ id }) => id), states.hands[index]);
      assert.equal(states.hands[index].length, 5);
      assert.equal(view.actions.length > 0, states.turn === index);
      const personalized = JSON.stringify(views[index]);
      for (const id of [...states.hands[1 - index], ...states.draw]) {
        assert.ok(!personalized.includes(id), id);
      }
    }

    // Let both streams observe the injected position before making the next real move.
    const position = paperPosition({ hands: [['clay-2-1'], ['clay-link', 'wheat-reroute']], turn: 1 });
    await fixture.pool.query('UPDATE matches SET state = $2::jsonb WHERE room_id = $1', [room.id, JSON.stringify(position)]);
    views = await Promise.all(actors.map((actor) => snapshot(actor.room(room))));
    await expectRoomEvents(views);
    const first = position.turn;
    const action = views[first].match!.view.actions[0].move as object;
    const request = command(views[first], action);
    await expectError(actors[1 - first].action(room, request), 409, 'INVALID_MOVE');
    await expectError(actors[first].action(room, command(views[first], { type: 'play', cardId: position.hands[first][0], lane: 'missing' })),
      409, 'INVALID_MOVE');
    assert.deepEqual(await readState(), position);
    const played = await snapshot(actors[first].action(room, request));
    assert.equal(played.revision, views[first].revision + 1);
    assert.deepEqual(await snapshot(actors[first].action(room, request)), played);
    await expectError(actors[first].action(room, { ...request, commandId: randomUUID() }), 409, 'STALE_REVISION');
    views = await Promise.all(actors.map((actor) => snapshot(actor.room(room))));
    await expectRoomEvents(views);
  } finally {
    streams.abort();
    await Promise.allSettled(watch.map((stream) => stream.return(undefined)));
  }

  const stored = await readState();
  assert.equal(stored.turn, 1);
  assert.equal(stored.bonusLane, 'right');
  const paused = await snapshot(owner.action(room, continuation(views[0], 'pause')));
  assert.equal(paused.match, undefined);
  // Simulate a new process without waiting for Node 24's pooled HTTP connections.
  fixture.app.server.closeAllConnections();
  await fixture.restart();
  assert.deepEqual(await readState(), stored);
  const reopened = await body<{ room: RoomView; code: string }>(owner.action(room, continuation(paused, 'reopen')));
  const resumed = await snapshot(owner.action(room, continuation(reopened.room, 'resume')));
  assert.deepEqual(resumed.match, views[0].match);
  const nextMove = views[1].match!.view.actions[0].move as object;
  await expectError(friend.action(room, command(resumed, nextMove)), 409, 'MATCH_RETURN_REQUIRED');
  const returned = await snapshot(friend.request('/rooms/join-invite', 'POST', { code: reopened.code }));
  assert.deepEqual(returned.match, views[1].match);
  assert.deepEqual(await readState(), stored);

  let next = returned;
  for (let steps = 0; steps < 300 && next.match?.status === 'active'; steps += 1) {
    const index = (await readState()).turn;
    const actor = actors[index];
    const viewing = await snapshot(actor.room(room));
    const move = viewing.match!.view.actions[0]?.move as object | undefined;
    assert.ok(move);
    next = await snapshot(actor.action(room, command(viewing, move)));
  }
  const results: Result[] = [];
  for (const [index, actor] of actors.entries()) {
    const final = (await snapshot(actor.room(room))).match;
    assert.equal(final?.status, 'finished');
    assert.equal(final.recordLocally, index === 1);
    assert.deepEqual(final.view.actions, []);
    assert.ok(final.view.cardPlay?.hand.every(({ targetActions }) => targetActions === undefined));
    results.push(final.result);
  }
  assert.deepEqual(results.map(({ outcome }) => outcome).sort(), ['loss', 'win']);
  assert.deepEqual((await body<Results>(owner.request('/me/results'))).results, results.slice(0, 1));
  const { rows } = await fixture.pool.query('SELECT principal_id, outcome FROM result_players WHERE match_id = $1', [results[0].matchId]);
  assert.deepEqual(rows, [{ principal_id: account.id, outcome: results[0].outcome }]);
  assert.equal(new Set(deckIds(await readState())).size, 60);
  assert.notEqual(guest.id, account.id);
});
