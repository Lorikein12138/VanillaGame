import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { JsonValue, Player, Results, RoomView, Session } from '../src/shared/platform.ts';
import { client, expectError } from './fixtures/room-client.ts';
import { fixtureAdmin, fixtureGame, roomFixtureModules, startRoomFixture } from './fixtures/rooms.ts';

const count = { operation: 'count', step: 1 };
const move = (room: RoomView, payload: JsonValue = count) => ({
  action: 'move', expectedRevision: room.revision, commandId: randomUUID(), move: payload,
});

async function snapshot(awaited: Promise<Response>, status = 200): Promise<RoomView> {
  const response = await awaited;
  const raw = await response.text();
  assert.equal(response.status, status, raw);
  assert.doesNotMatch(raw, /fixture-server-only|invitation_digest|"email"|"state"|"seat_results"/);
  return JSON.parse(raw);
}

async function setupClients(origin: string) {
  const admin = client(origin);
  const owner = client(origin);
  const visitor = client(origin);
  const outsider = client(origin);
  assert.equal((await admin.request('/auth/login', 'POST', fixtureAdmin)).status, 200);
  assert.equal((await admin.request(`/admin/games/${fixtureGame.id}`, 'PATCH', { enabled: true })).status, 200);
  const ownerPlayer = await owner.guest();
  const visitorPlayer = await visitor.guest();
  const outsiderPlayer = await outsider.guest();
  return { admin, owner, visitor, outsider, ownerPlayer, visitorPlayer, outsiderPlayer };
}

async function upgrade(actor: ReturnType<typeof client>, address: string, fixture: Awaited<ReturnType<typeof startRoomFixture>>) {
  const input = { email: address, password: 'match-test-only-password', displayName: '验收玩家' };
  assert.equal((await actor.request('/auth/register', 'POST', input)).status, 202);
  const link = new URL(fixture.outbox.at(-1)!.text.split('\n').at(-1)!);
  const token = new URLSearchParams(link.hash.slice(1)).get('token');
  const response = await actor.request('/auth/verify-email', 'POST', { token, password: input.password });
  assert.equal(response.status, 200);
  return (await response.json() as Session).player!;
}

async function waitingRoom(owner: ReturnType<typeof client>, visitor: ReturnType<typeof client>) {
  const room = await snapshot(owner.request('/rooms', 'POST', {
    gameId: fixtureGame.id, name: '玩法验收', visibility: 'private', capacity: 2,
  }), 201);
  const response = await owner.action(room, { action: 'invite' });
  assert.equal(response.status, 200);
  const { code } = await response.json();
  await snapshot(visitor.request('/rooms/join-invite', 'POST', { gameId: room.game.id, number: room.number, code }));
  return { room: await snapshot(visitor.action(room, { action: 'ready', ready: true })), code };
}

function checkMark(room: RoomView, own: string, other: string) {
  assert.ok(room.match);
  assert.equal((room.match.view.details as { mark: string }).mark, own);
  assert.ok(room.match.view.summary.includes(own));
  assert.equal(JSON.stringify(room).includes(other), false);
}

test('move validation accepts paired Unicode and rejects unsupported strings and deep nesting', { timeout: 25_000 }, async (t) => {
  const [oldGame, game] = roomFixtureModules;
  const validMove = { label: '🂡', nested: { '牌🃏': ['🂢'] } };
  let calls = 0;
  const fixture = await startRoomFixture(false, [oldGame, {
    ...game, move(state, payload, actor, context) {
      calls++;
      assert.deepEqual(payload, validMove);
      return game.move(state, count, actor, context);
    },
  }]);
  t.after(() => fixture.close());
  const { owner, visitor } = await setupClients(fixture.origin);
  const { room } = await waitingRoom(owner, visitor);
  const started = await snapshot(owner.action(room, { action: 'start' }));

  let deepMove: JsonValue = 'x'.repeat(4_100);
  for (let depth = 0; depth < 1_800; depth++) deepMove = [deepMove];
  const invalidMoves: JsonValue[] = [
    'nul\0', { nested: [{ label: 'nul\0' }] }, { 'nul\0': 1 },
    'high\ud800', { nested: ['low\udfff'] }, { 'high\ud800': 1 }, { nested: { 'low\udfff': 1 } },
    deepMove,
  ];
  for (const payload of invalidMoves) {
    await expectError(owner.action(room, move(started, payload)), 400, 'INVALID_INPUT');
  }
  assert.deepEqual(await snapshot(owner.room(room)), started);
  assert.equal((await fixture.pool.query('SELECT 1 FROM match_commands')).rowCount, 0);
  assert.equal(calls, 0);

  const accepted = await snapshot(owner.action(room, move(started, validMove)));
  assert.equal(accepted.revision, started.revision + 1);
  assert.equal(calls, 1);
  assert.deepEqual((await fixture.pool.query('SELECT move FROM match_commands')).rows, [{ move: validMove }]);
});

test('persisted actions, personalized streams, retry, atomic settlement and result privacy', { timeout: 25_000 }, async (t) => {
  let rejectSettlement = true;
  const [oldGame, game] = roomFixtureModules;
  const fixture = await startRoomFixture(false, [oldGame, {
    ...game, result(state, seats) {
      const outcomes = game.result(state, seats);
      return rejectSettlement && outcomes ? outcomes.slice(0, 1) : outcomes;
    },
  }]);
  const stop = new AbortController();
  t.after(async () => { stop.abort(); await fixture.close(); });
  const { admin, owner, visitor, outsider, ownerPlayer, visitorPlayer } = await setupClients(fixture.origin);
  assert.equal((await admin.request('/admin/settings', 'PATCH', { smtp: {
    enabled: true, host: 'mail.example.com', port: 587, tls: 'starttls', username: '', sender: 'game@example.com',
  } })).status, 200);
  assert.equal((await upgrade(owner, 'match-owner@example.com', fixture)).id, ownerPlayer.id);

  const { room, code } = await waitingRoom(owner, visitor);
  await expectError(owner.action(room, move(room)), 409, 'MATCH_NOT_STARTED');
  const started = await snapshot(owner.action(room, { action: 'start' }));
  assert.equal(started.viewerId, ownerPlayer.id);
  assert.equal(started.match?.status, 'active');
  assert.equal(started.revision, room.revision + 1);
  assert.deepEqual(started.members, room.members);
  assert.deepEqual(await snapshot(owner.action(room, { action: 'start' })), started);
  assert.equal((await fixture.pool.query('SELECT invitation_digest FROM rooms WHERE id = $1', [room.id])).rows[0].invitation_digest, null);
  await expectError(outsider.request('/rooms/join-invite', 'POST', { gameId: room.game.id, number: room.number, code }), 404, 'INVALID_INVITE');
  await expectError(outsider.room(room), 404, 'ROOM_NOT_FOUND');
  await expectError(outsider.action(room, move(started)), 404, 'ROOM_NOT_FOUND');

  const { rows: [stored] } = await fixture.pool.query('SELECT id, state FROM matches WHERE room_id = $1', [room.id]);
  const [ownerMark, visitorMark] = stored.state.marks;
  assert.equal(stored.state.serverOnly, 'fixture-server-only');
  checkMark(started, ownerMark, visitorMark);
  const visitorView = await snapshot(visitor.room(room));
  checkMark(visitorView, visitorMark, ownerMark);
  assert.equal(visitorView.match?.view.actions.length, 0);
  const stream = visitor.events(room.id, room.generation, stop.signal);
  const initialEvent = (await stream.next()).value;
  assert.equal(initialEvent?.event, 'room');
  assert.deepEqual(initialEvent?.data, visitorView);

  await expectError(visitor.action(room, move(started)), 409, 'INVALID_MOVE');
  await expectError(owner.action(room, move(started, { operation: 'count', step: 2 })), 409, 'INVALID_MOVE');
  await expectError(owner.action(room, { ...move(started), playerId: visitorPlayer.id }), 400, 'INVALID_INPUT');
  assert.equal((await fixture.pool.query('SELECT 1 FROM match_commands')).rowCount, 0);

  const commands = [move(started), move(started)];
  const firstRound = await Promise.all(commands.map((command) => owner.action(room, command)));
  const success = firstRound.findIndex((response) => response.status === 200);
  assert.ok(success >= 0);
  const first = await snapshot(Promise.resolve(firstRound[success]));
  await expectError(Promise.resolve(firstRound[1 - success]), 409, 'STALE_REVISION');
  assert.equal(first.revision, started.revision + 1);
  const event = (await stream.next()).value;
  assert.equal(event?.event, 'room');
  assert.equal(event?.data.revision, first.revision);
  checkMark(event?.data, visitorMark, ownerMark);
  await stream.return(undefined);
  const retry = { ...commands[success], move: { step: 1, operation: 'count' } };
  assert.deepEqual(await snapshot(owner.action(room, retry)), first);
  await expectError(owner.action(room, { ...retry, move: { step: 1, operation: 'other' } }), 409, 'COMMAND_ID_REUSED');
  await expectError(owner.action(room, { ...retry, expectedRevision: first.revision }), 409, 'COMMAND_ID_REUSED');

  await fixture.restart();
  assert.deepEqual(await snapshot(owner.room(room)), first);
  checkMark(await snapshot(visitor.room(room)), visitorMark, ownerMark);
  const terminal = move(first);
  const failure = await visitor.action(room, terminal);
  assert.equal(failure.status, 500);
  assert.deepEqual(await failure.json(), { code: 'INTERNAL_ERROR', message: '服务暂时不可用，请稍后重试。' });
  assert.deepEqual(await snapshot(owner.room(room)), first);
  assert.equal((await fixture.pool.query('SELECT 1 FROM match_results')).rowCount, 0);
  assert.equal((await fixture.pool.query('SELECT 1 FROM match_commands')).rowCount, 1);
  rejectSettlement = false;

  const attempts = await Promise.all([visitor.action(room, terminal), visitor.action(room, terminal)]);
  const result = await snapshot(Promise.resolve(attempts[0]));
  assert.deepEqual(await snapshot(Promise.resolve(attempts[1])), result);
  await expectError(visitor.action(room, move(first)), 409, 'STALE_REVISION');
  assert.equal(result.revision, first.revision + 1);
  assert.ok(result.match?.status === 'finished');
  assert.equal(result.match.recordLocally, true);
  assert.equal(result.match.result.outcome, 'win');
  assert.equal(result.match.result.matchId, stored.id);
  assert.deepEqual(result.match.view.actions, []);
  checkMark(result, visitorMark, ownerMark);
  const ownerEnded = await snapshot(owner.room(room));
  assert.ok(ownerEnded.match?.status === 'finished');
  assert.equal(ownerEnded.match.recordLocally, false);
  assert.equal(ownerEnded.match.result.outcome, 'loss');
  assert.deepEqual(await snapshot(owner.action(room, retry)), ownerEnded);
  await expectError(owner.action(room, move(ownerEnded)), 409, 'MATCH_FINISHED');
  assert.equal((await fixture.pool.query('SELECT 1 FROM match_results')).rowCount, 1);
  assert.equal((await fixture.pool.query('SELECT 1 FROM match_commands')).rowCount, 2);
  assert.deepEqual((await fixture.pool.query('SELECT principal_id, outcome FROM result_players')).rows,
    [{ principal_id: ownerPlayer.id, outcome: 'loss' }]);

  async function resultsFor(actor: ReturnType<typeof client>, player?: Player) {
    const response = await actor.request(player ? `/users/${player.id}/results` : '/me/results');
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.doesNotMatch(body, /example\.com|fixture-server-only|密签/);
    return (JSON.parse(body) as Results).results;
  }
  assert.deepEqual(await resultsFor(owner), [ownerEnded.match.result]);
  assert.deepEqual(await resultsFor(outsider, ownerPlayer), [ownerEnded.match.result]);
  assert.equal((await owner.request('/me', 'PATCH', { resultsPublic: false })).status, 200);
  await expectError(outsider.request(`/users/${ownerPlayer.id}/results`), 404, 'RESULTS_UNAVAILABLE');
  await expectError(admin.request(`/users/${ownerPlayer.id}/results`), 404, 'RESULTS_UNAVAILABLE');
  assert.deepEqual(await resultsFor(owner, ownerPlayer), [ownerEnded.match.result]);
  assert.deepEqual(await resultsFor(visitor), []);
  await expectError(outsider.request(`/users/${visitorPlayer.id}/results`), 404, 'RESULTS_UNAVAILABLE');
  assert.equal((await upgrade(visitor, 'match-visitor@example.com', fixture)).id, visitorPlayer.id);
  assert.deepEqual(await resultsFor(visitor), []);
  assert.deepEqual(await resultsFor(outsider, visitorPlayer), []);
  assert.deepEqual((await snapshot(visitor.room(room))).match, result.match);
});

test('old started rooms initialize once under their exact version after rollback and restart', { timeout: 25_000 }, async (t) => {
  let failSetup = true;
  let successfulSetups = 0;
  const brokenSetup = () => { throw new Error('fixture-server-only'); };
  const [oldGame, currentGame] = roomFixtureModules;
  const older = { ...oldGame, setup(context: Parameters<typeof oldGame.setup>[0]) {
    if (failSetup) return brokenSetup();
    successfulSetups++;
    return oldGame.setup(context);
  } };
  const fixture = await startRoomFixture(false, [older, { ...currentGame, setup: brokenSetup }]);
  t.after(() => fixture.close());
  const { owner, visitor } = await setupClients(fixture.origin);
  const { room, code } = await waitingRoom(owner, visitor);
  await expectError(owner.action(room, { action: 'start' }), 500, 'INTERNAL_ERROR');
  const waiting = await snapshot(owner.room(room));
  assert.equal(waiting.status, 'waiting');
  assert.equal(waiting.revision, room.revision);
  assert.equal(waiting.match, undefined);
  await snapshot(visitor.request('/rooms/join-invite', 'POST', { gameId: room.game.id, number: room.number, code }));

  await fixture.pool.query("UPDATE rooms SET status = 'started', game_version = '1' WHERE id = $1", [room.id]);
  const legacy = await snapshot(visitor.room(room));
  assert.equal(legacy.game.version, '1');
  assert.equal(legacy.status, 'started');
  assert.equal(legacy.match, undefined);
  await expectError(visitor.action(room, { action: 'start' }), 403, 'HOST_REQUIRED');
  await expectError(visitor.request('/rooms/join-invite', 'POST', { gameId: room.game.id, number: room.number, code }), 404, 'INVALID_INVITE');
  await expectError(owner.action(room, { action: 'start' }), 500, 'INTERNAL_ERROR');
  assert.deepEqual(await snapshot(visitor.room(room)), legacy);
  assert.equal((await fixture.pool.query('SELECT 1 FROM matches')).rowCount, 0);

  await fixture.restart([currentGame]);
  await expectError(owner.room(room), 409, 'GAME_VERSION_UNAVAILABLE');
  await expectError(owner.action(room, { action: 'start' }), 409, 'GAME_VERSION_UNAVAILABLE');
  assert.equal((await fixture.pool.query('SELECT 1 FROM matches')).rowCount, 0);

  failSetup = false;
  await fixture.restart([older, currentGame]);
  const [first, second] = await Promise.all([0, 1].map(() => snapshot(owner.action(room, { action: 'start' }))));
  assert.deepEqual(first, second);
  assert.equal(first.game.version, '1');
  assert.match(first.match?.view.summary ?? '', /验收版本 1/);
  assert.equal(first.revision, room.revision + 1);
  assert.deepEqual(first.members, room.members);
  assert.equal(successfulSetups, 1);

  await fixture.restart([currentGame]);
  await expectError(owner.action(room, move(first)), 409, 'GAME_VERSION_UNAVAILABLE');
  assert.equal((await fixture.pool.query('SELECT id FROM matches')).rows[0].id, first.match?.id);
  await fixture.restart([older, currentGame]);
  assert.deepEqual(await snapshot(owner.room(room)), first);
});
