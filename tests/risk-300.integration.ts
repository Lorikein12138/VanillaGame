import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import type { JsonValue, RoomView } from '../src/shared/platform.ts';
import type { RiskTable } from '../src/shared/risk-300.ts';
import { legacyRiskGame, riskGame } from '../src/shared/risk-300.ts';
import { registeredGames } from '../src/server/games.ts';
import { client, expectError } from './fixtures/room-client.ts';
import { fixtureAdmin, fixtureGame, olderFixtureGame, roomFixtureModules, startRoomFixture } from './fixtures/rooms.ts';

type Client = ReturnType<typeof client>;
type Fixture = Awaited<ReturnType<typeof startRoomFixture>>;
const table = (room: RoomView) => room.match?.view.details as unknown as RiskTable;
const clock = (room: RoomView) => room.match?.status === 'active' ? room.match.decision : undefined;
const move = (room: RoomView, action: JsonValue) => ({
  action: 'move', commandId: randomUUID(), expectedRevision: room.revision, move: action,
});
async function snapshot(response: Promise<Response>, status = 200): Promise<RoomView> {
  const result = await response;
  const value = await result.json();
  assert.equal(result.status, status, JSON.stringify(value));
  return value as RoomView;
}

async function until<T>(get: () => Promise<T>, condition: (value: T) => boolean, seconds = 5) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const result = await get();
    if (condition(result)) return result;
    await setTimeout(35);
  }
  assert.fail('The awaited server decision did not arrive');
}

async function configuredRoom(fixture: Fixture, capacity = 2) {
  const admin = client(fixture.origin);
  assert.equal((await admin.request('/admin/auth/login', 'POST', fixtureAdmin)).status, 200);
  assert.equal((await admin.request(`/admin/games/${riskGame.id}`, 'PATCH', { enabled: true })).status, 200);
  const owner = client(fixture.origin);
  await owner.guest();
  const room = await snapshot(owner.request('/rooms', 'POST', {
    gameId: riskGame.id, name: '险点练习', visibility: 'public', capacity,
  }), 201);
  return { owner, room };
}

function openEvents(actor: Client, room: RoomView) {
  const controller = new AbortController();
  const stream = actor.events(room.id, room.generation, controller.signal);
  return {
    open: () => stream.next(),
    async close() {
      controller.abort();
      await stream.return(undefined).catch(() => {});
    },
  };
}

test('Risk creates v2 rooms and discovers only v1 rooms within the new capacity range', { timeout: 20_000 }, async (t) => {
  const fixture = await startRoomFixture(false, [...registeredGames, ...roomFixtureModules]);
  t.after(() => fixture.close());
  const { pool } = fixture;
  const { owner, room: small } = await configuredRoom(fixture, 4);
  const outsider = client(fixture.origin);
  await outsider.guest();
  await pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [fixtureGame.id]);
  const catalog = await (await outsider.request('/games')).json();
  assert.deepEqual(catalog.games, [riskGame, olderFixtureGame, fixtureGame]);
  assert.equal(small.game.version, riskGame.version);
  const create = (capacity: number, gameId: string = riskGame.id, visibility = 'public') =>
    owner.request('/rooms', 'POST', { name: '验证容量 ' + capacity, visibility, capacity, gameId });
  for (const capacity of [1, 5]) await expectError(create(capacity), 400, 'INVALID_CAPACITY');
  await expectError(owner.action(small, { action: 'settings', name: small.name, visibility: 'public', capacity: 5 }), 400, 'INVALID_CAPACITY');
  const large = await snapshot(create(3), 201);
  const modern = await snapshot(create(2), 201);
  const other = await snapshot(create(2, fixtureGame.id), 201);
  const privateLegacy = await snapshot(create(3, riskGame.id, 'private'), 201);
  await pool.query('UPDATE rooms SET game_version = $2 WHERE id = ANY($1)', [[large.id, small.id, privateLegacy.id], legacyRiskGame.version]);
  await pool.query('UPDATE rooms SET capacity = 8 WHERE id = ANY($1)', [[large.id, privateLegacy.id]]);
  await pool.query('UPDATE rooms SET game_version = $2, capacity = 8 WHERE id = $1', [other.id, olderFixtureGame.version]);

  const list = async () => (await (await outsider.request('/rooms')).json()).rooms as RoomView[];
  assert.deepEqual((await list()).map(({ id }) => id), [small.id, modern.id, other.id]);
  const match = (actor: Client) => actor.request('/match', 'POST', { gameId: riskGame.id });
  const matched = await snapshot(match(outsider));
  assert.equal(matched.id, small.id);
  assert.deepEqual(matched.game, legacyRiskGame);

  await pool.query('UPDATE rooms SET waiting_idle_deadline_at = clock_timestamp() - interval \'1 second\' WHERE id = $1', [modern.id]);
  const racer = client(fixture.origin);
  await racer.guest();
  const locker = await pool.connect();
  let pending: Promise<Response> | undefined;
  try {
    await locker.query('BEGIN');
    const { rows: [{ pid }] } = await locker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await locker.query('UPDATE rooms SET capacity = 5 WHERE id = $1', [small.id]);
    pending = match(racer);
    await until(() => pool.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]),
      ({ rowCount }) => !!rowCount);
    await locker.query('COMMIT');
  } finally {
    await locker.query('ROLLBACK');
    locker.release();
  }
  assert.ok(pending);
  await expectError(pending, 404, 'NO_MATCH');
  assert.deepEqual((await list()).map(({ id }) => id), [other.id]);
  assert.deepEqual((await snapshot(outsider.request(`/rooms/${large.id}/join`, 'POST', {}))).game, legacyRiskGame);
  assert.equal((await snapshot(owner.room(large))).capacity, 8);
  const myRooms = await (await owner.request('/me/rooms')).json();
  assert.ok(myRooms.rooms.some(({ roomId, gameVersion }: { roomId: string; gameVersion: string }) =>
    roomId === large.id && gameVersion === legacyRiskGame.version));
  const share = await owner.action(privateLegacy, { action: 'invite' });
  assert.equal(share.status, 200);
  const { code } = await share.json() as { code: string };
  assert.ok(code);
  const invited = await snapshot(racer.request('/rooms/join-invite', 'POST', {
    gameId: riskGame.id, number: privateLegacy.number, code,
  }));
  assert.deepEqual(invited.game, legacyRiskGame);
});

test('one human can play with an AI seat and target selection gets its own authoritative deadline', { timeout: 25_000 }, async (t) => {
  const fixture = await startRoomFixture(false, 'registered');
  const streams: ReturnType<typeof openEvents>[] = [];
  t.after(async () => {
    await Promise.all(streams.map((stream) => stream.close()));
    fixture.app.server.closeAllConnections();
    await fixture.close();
  });
  const { owner, room } = await configuredRoom(fixture);
  const idleDeadline = async () => (await fixture.pool.query('SELECT waiting_idle_deadline_at::text AS deadline FROM rooms WHERE id = $1',
    [room.id])).rows[0].deadline;
  const initialDeadline = await idleDeadline();
  const added = await snapshot(owner.action(room, { action: 'add-bot' }));
  assert.equal(await idleDeadline(), initialDeadline, 'a bot seat cannot extend the room deadline');
  assert.equal(added.supportsBots, true);
  const bot = added.members.find(({ isBot }) => isBot)!;
  assert.equal(bot.ready, true);
  await expectError(owner.action(added, { action: 'transfer', playerId: bot.id }), 400, 'INVALID_MEMBER');
  const beforeStart = openEvents(owner, added);
  streams.push(beforeStart);
  await beforeStart.open();
  const started = await snapshot(owner.action(added, { action: 'start' }));
  assert.ok(clock(started)!.remainingMs! >= 29_000 && clock(started)!.remainingMs! <= 30_000);
  await until(() => snapshot(owner.room(room)), (state) => clock(state)?.actorId === room.viewerId);
  const { rows: [initial] } = await fixture.pool.query('SELECT state FROM matches WHERE room_id = $1', [room.id]);
  initial.state.deck = [7, 5, 'bomb'];
  initial.state.players[1].numbers = [10];
  await fixture.pool.query('UPDATE matches SET state = $2 WHERE room_id = $1', [room.id, JSON.stringify(initial.state)]);
  const readStarted = performance.now();
  const playable = await snapshot(owner.room(room));
  const { rows: [database] } = await fixture.pool.query<{ remaining: number }>(`SELECT
    GREATEST(0, CEIL(EXTRACT(EPOCH FROM (decision_deadline_at - clock_timestamp())) * 1000))::integer AS remaining
    FROM matches WHERE room_id = $1`, [room.id]);
  assert.ok(clock(playable)!.remainingMs! >= database.remaining);
  assert.ok(clock(playable)!.remainingMs! - database.remaining <= performance.now() - readStarted + 20);
  const steady = openEvents(owner, playable);
  streams.push(steady);
  const firstFrame = await steady.open();
  assert.ok(clock(firstFrame.value!.data as RoomView)!.remainingMs! > 0);
  const unsolicitedFrame = steady.open().then((next) => !next.done, () => false);
  assert.equal(await Promise.race([unsolicitedFrame, setTimeout(1250, false)]), false);
  await steady.close();
  const firstDeadline = Date.parse(clock(playable)!.deadline);
  const responses = await Promise.all([
    owner.action(playable, move(playable, { type: 'draw' })),
    owner.action(playable, move(playable, { type: 'draw' })),
  ]);
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);
  const pending = await responses.find(({ ok }) => ok)!.json() as RoomView;
  assert.equal(pending.revision, playable.revision + 1);
  assert.equal(table(pending).pending, 'bomb');
  assert.equal(clock(pending)?.actorId, room.viewerId);
  assert.ok(Date.parse(clock(pending)!.deadline) > firstDeadline);
  assert.ok(clock(pending)!.remainingMs! >= 29_000 && clock(pending)!.remainingMs! <= 30_000);
  assert.deepEqual(pending.match!.view.actions.map(({ id }) => id), [`target:${bot.id}`]);

  await fixture.pool.query("UPDATE matches SET decision_deadline_at = clock_timestamp() - interval '1 second' WHERE room_id = $1", [room.id]);
  const timedOut = await until(() => snapshot(owner.room(room)), (state) => state.revision > pending.revision);
  assert.equal(table(timedOut).pending, null);
  assert.equal(clock(timedOut)?.actorId, bot.id);
  const readBotSchedule = async () => (await fixture.pool.query<{ delay: number; execution: Date }>(`SELECT
    EXTRACT(EPOCH FROM (bot_execute_at - decision_opened_at))::float8 AS delay, bot_execute_at AS execution
    FROM matches WHERE room_id = $1`, [room.id])).rows[0];
  const schedule = await readBotSchedule();
  assert.ok(schedule.delay >= 1 && schedule.delay <= 3);
  assert.deepEqual(await readBotSchedule(), schedule);
  assert.deepEqual(table(timedOut).seats.find(({ id }) => id === bot.id)?.numbers.includes(10), true);
  const { rows: [botTurn] } = await fixture.pool.query('SELECT state FROM matches WHERE room_id = $1', [room.id]);
  botTurn.state.deck.push('freeze');
  await fixture.pool.query('UPDATE matches SET state = $2 WHERE room_id = $1', [room.id, JSON.stringify(botTurn.state)]);
  assert.ok((await fixture.pool.query(`SELECT 1 FROM match_commands c JOIN matches m ON m.id = c.match_id
    WHERE m.room_id = $1 AND c.principal_id = $2 AND c.move = '{"type":"timeout"}'::jsonb`, [room.id, room.viewerId])).rowCount);
  const botTarget = await until(() => snapshot(owner.room(room)), (state) => table(state).pending === 'freeze');
  assert.equal(clock(botTarget)?.actorId, bot.id);
  const targetSchedule = await readBotSchedule();
  assert.ok(targetSchedule.delay >= 1 && targetSchedule.delay <= 3);
  assert.ok(targetSchedule.execution > schedule.execution);
  await until(() => fixture.pool.query(`SELECT 1 FROM match_commands c JOIN matches m ON m.id = c.match_id
    WHERE m.room_id = $1 AND c.principal_id = $2 AND c.move->>'type' = 'target'`, [room.id, bot.id]), (result) => Boolean(result.rowCount));
});

test('one remaining browser stream prevents takeover and a truly disconnected seat banks through AI', { timeout: 20_000 }, async (t) => {
  const fixture = await startRoomFixture(false, 'registered');
  const streams: ReturnType<typeof openEvents>[] = [];
  t.after(async () => {
    await Promise.all(streams.map((stream) => stream.close()));
    fixture.app.server.closeAllConnections();
    await fixture.close();
  });
  const { owner, room } = await configuredRoom(fixture);
  const friend = client(fixture.origin);
  const friendPlayer = await friend.guest();
  await snapshot(friend.request(`/rooms/${room.id}/join`, 'POST', {}));
  const ready = await snapshot(friend.action(room, { action: 'ready', ready: true }));
  streams.push(openEvents(owner, ready), openEvents(owner, ready), openEvents(friend, ready));
  await Promise.all(streams.map((stream) => stream.open()));
  const started = await snapshot(owner.action(ready, { action: 'start' }));
  const { rows: [initial] } = await fixture.pool.query('SELECT state FROM matches WHERE room_id = $1', [room.id]);
  initial.state.current = 0;
  initial.state.players = [
    { numbers: [5, 6, 7, 8], score: 0, roundPoints: 0, status: 'active', opened: true, shield: false, frozen: false },
    { numbers: [1], score: 0, roundPoints: 0, status: 'active', opened: true, shield: false, frozen: false },
  ];
  await fixture.pool.query(`UPDATE matches SET state = $2, decision_actor_id = $3,
    decision_opened_at = clock_timestamp() - interval '8 seconds',
    decision_deadline_at = clock_timestamp() + interval '25 seconds'
    WHERE room_id = $1`, [room.id, JSON.stringify(initial.state), room.viewerId]);
  await streams[0].close();
  await setTimeout(3100);
  const stillPresent = await snapshot(friend.room(room));
  assert.equal(stillPresent.revision, started.revision);
  assert.equal(stillPresent.members.find(({ id }) => id === room.viewerId)?.aiControlled, undefined);
  await streams[1].close();
  const controlled = await until(() => snapshot(friend.room(room)), (state) => state.revision > started.revision, 7);
  assert.equal(controlled.revision, started.revision + 1);
  assert.equal(clock(controlled)?.actorId, friendPlayer.id);
  assert.equal(table(controlled).seats.find(({ id }) => id === room.viewerId)?.score, 30);
  const ownerSeat = (frame: RoomView) => frame.members.find(({ id }) => id === room.viewerId);
  assert.equal(ownerSeat(controlled)?.online, false);
  assert.equal(ownerSeat(controlled)?.aiControlled, true);
  const observed = await until(async () => (await streams[2].open()).value?.data as RoomView | undefined,
    (frame) => !!frame && frame.revision === controlled.revision);
  assert.equal(ownerSeat(observed!)?.aiControlled, true);
  await expectError(owner.action(started, move(started, { type: 'draw' })), 409, 'STALE_REVISION');
  const returning = openEvents(owner, controlled);
  streams.push(returning);
  const returned = await returning.open();
  assert.equal(ownerSeat(returned.value?.data as RoomView)?.online, true);
  assert.equal(ownerSeat(returned.value?.data as RoomView)?.aiControlled, undefined);
  assert.equal(ownerSeat(await snapshot(friend.room(room)))?.aiControlled, undefined);
  await returning.close();
  await fixture.pool.query(`UPDATE room_presence SET expires_at = clock_timestamp() - interval '1 second'
    WHERE room_id = $1 AND principal_id = $2`, [room.id, room.viewerId]);
  const offlineAgain = ownerSeat(await snapshot(friend.room(room)));
  assert.equal(offlineAgain?.online, false);
  assert.equal(offlineAgain?.aiControlled, undefined);
});

test('an AI win for an absent guest is visible only to original members and is stored as a guest result', { timeout: 12_000 }, async (t) => {
  const fixture = await startRoomFixture(false, 'registered');
  t.after(async () => {
    fixture.app.server.closeAllConnections();
    await fixture.close();
  });
  const { owner, room } = await configuredRoom(fixture);
  const friend = client(fixture.origin);
  const original = await friend.guest();
  await snapshot(friend.request(`/rooms/${room.id}/join`, 'POST', {}));
  const ready = await snapshot(friend.action(room, { action: 'ready', ready: true }));
  await snapshot(owner.action(ready, { action: 'start' }));
  const { rows: [initial] } = await fixture.pool.query('SELECT state FROM matches WHERE room_id = $1', [room.id]);
  initial.state.current = 1;
  initial.state.players[0].opened = true;
  initial.state.players[1] = { numbers: [8, 9, 10], score: 280, roundPoints: 0, status: 'active', opened: true, shield: false, frozen: false };
  await fixture.pool.query('UPDATE matches SET state = $2, decision_actor_id = $3 WHERE room_id = $1', [room.id, JSON.stringify(initial.state), original.id]);
  await fixture.pool.query("UPDATE matches SET decision_opened_at = clock_timestamp() - interval '10 seconds' WHERE room_id = $1", [room.id]);
  const finished = await until(() => snapshot(friend.room(room)), (state) => state.match?.status === 'finished');
  assert.equal(finished.match?.status, 'finished');
  assert.equal(finished.match?.result.outcome, 'win');
  assert.equal(finished.match?.recordLocally, true);
  assert.deepEqual(finished.match?.view.actions, []);
  const outsider = client(fixture.origin);
  await expectError(outsider.room(room), 401, 'SESSION_REQUIRED');
  await outsider.guest();
  await expectError(outsider.room(room), 404, 'ROOM_NOT_FOUND');
});

test('requested AI seats remain fixed across concurrent adds, capacity validation and removal', { timeout: 12_000 }, async (t) => {
  const fixture = await startRoomFixture(false, 'registered');
  t.after(() => fixture.close());
  const { owner, room } = await configuredRoom(fixture, 4);
  const friend = client(fixture.origin);
  await friend.guest();
  await snapshot(friend.request(`/rooms/${room.id}/join`, 'POST', {}));
  await expectError(friend.action(room, { action: 'add-bot', seat: 4 }), 403, 'HOST_REQUIRED');
  await expectError(owner.action(room, { action: 'add-bot', seat: 0 }), 400, 'INVALID_INPUT');
  await expectError(owner.action(room, { action: 'add-bot', seat: 5 }), 400, 'INVALID_SEAT');

  const attempts = await Promise.all(Array.from({ length: 2 }, () => owner.action(room, { action: 'add-bot', seat: 4 })));
  assert.deepEqual(attempts.map(({ status }) => status).sort(), [200, 409]);
  assert.equal((await attempts.find(({ status }) => status === 409)!.json()).code, 'SEAT_OCCUPIED');
  const added = await attempts.find(({ ok }) => ok)!.json() as RoomView;
  assert.deepEqual(added.members.map(({ seat }) => seat), [1, 2, 4]);
  const bot = added.members.find(({ isBot }) => isBot)!;
  await expectError(owner.action(room, { action: 'settings', name: room.name, visibility: room.visibility, capacity: 3 }), 400, 'INVALID_CAPACITY');
  const removed = await snapshot(owner.action(room, { action: 'remove', playerId: bot.id }));
  assert.deepEqual(removed.members.map(({ seat }) => seat), [1, 2]);
  assert.equal((await fixture.pool.query('SELECT 1 FROM principals WHERE bot_room_id = $1', [room.id])).rowCount, 0);
  const legacy = await snapshot(owner.action(room, { action: 'add-bot' }));
  assert.deepEqual(legacy.members.map(({ seat }) => seat), [1, 2, 3]);
});

test('host exit leaves its chair to AI and the remaining player settles before returning to the lobby', { timeout: 16_000 }, async (t) => {
  const fixture = await startRoomFixture(false, 'registered');
  const streams: ReturnType<typeof openEvents>[] = [];
  t.after(async () => {
    await Promise.all(streams.map((stream) => stream.close()));
    fixture.app.server.closeAllConnections();
    await fixture.close();
  });
  const { owner, room } = await configuredRoom(fixture);
  const friend = client(fixture.origin);
  const player = await friend.guest();
  await snapshot(friend.request(`/rooms/${room.id}/join`, 'POST', {}));
  const ready = await snapshot(friend.action(room, { action: 'ready', ready: true }));
  streams.push(openEvents(owner, ready), openEvents(friend, ready));
  await Promise.all(streams.map((stream) => stream.open()));
  const started = await snapshot(owner.action(ready, { action: 'start' }));
  const { rows: [initial] } = await fixture.pool.query('SELECT state FROM matches WHERE room_id = $1', [room.id]);
  initial.state.current = 0;
  initial.state.players = [
    { numbers: [5, 6, 7, 8], score: 0, roundPoints: 0, status: 'active', opened: true, shield: false, frozen: false },
    { numbers: [8, 9, 10], score: 280, roundPoints: 0, status: 'active', opened: true, shield: false, frozen: false },
  ];
  await fixture.pool.query(`UPDATE matches SET state = $2, decision_actor_id = $3, decision_opened_at = clock_timestamp(),
    decision_deadline_at = clock_timestamp() + interval '30 seconds' WHERE room_id = $1`,
  [room.id, JSON.stringify(initial.state), room.viewerId]);
  const path = `/rooms/${room.id}`;
  const departure = { matchId: started.match!.id, presenceGeneration: started.viewerPresenceGeneration };
  assert.deepEqual(await (await owner.request(path + '/exit-game', 'POST', departure)).json(), { left: true });
  await expectError(owner.room(room), 409, 'MATCH_HOST_EXITED');
  await expectError(owner.action(room, { ...move(started, { type: 'settle' }), ...departure }), 409, 'MATCH_SEAT_EXITED');
  const continued = await until(() => snapshot(friend.room(room)), (frame) => clock(frame)?.actorId === player.id, 7);
  assert.deepEqual(continued.members.map(({ id, seat }) => [id, seat]), [[room.viewerId, 1], [player.id, 2]]);
  assert.equal(continued.members[0].online, false);
  assert.equal(continued.members[0].aiControlled, true);
  assert.equal(table(continued).seats[0].score, 30);
  const finished = await snapshot(friend.action(continued, move(continued, { type: 'settle' })));
  assert.equal(finished.match?.status, 'finished');
  if (finished.match?.status !== 'finished') return;
  assert.equal(finished.match.returnToLobby, true);
  assert.equal(finished.match.result.outcome, 'win');
  assert.deepEqual(finished.match.ending.participants.map(({ id, outcome }) => [id, outcome]), [[room.viewerId, 'loss'], [player.id, 'win']]);
  assert.equal((await snapshot(friend.room(room))).match?.status, 'finished');
  assert.deepEqual((await (await friend.request('/me/rooms')).json()).rooms.map(({ status }: { status: string }) => status), ['finished']);
  const outsider = client(fixture.origin);
  await outsider.guest();
  await expectError(outsider.room(room), 404, 'ROOM_NOT_FOUND');
  await expectError(outsider.request(`${path}/join`, 'POST', {}), 404, 'ROOM_NOT_FOUND');
  assert.deepEqual(await (await friend.request(path + '/exit-game', 'POST', { matchId: departure.matchId })).json(), { left: true });
  assert.deepEqual((await (await friend.request('/me/rooms')).json()).rooms, []);
  assert.deepEqual((await fixture.pool.query(`SELECT r.status, m.cancelled_at, m.decision_actor_id, m.close_after_finish,
    EXISTS (SELECT 1 FROM match_results result WHERE result.match_id = m.id) AS has_result
    FROM rooms r JOIN matches m ON m.room_id = r.id WHERE r.id = $1`, [room.id])).rows,
  [{ status: 'closed', cancelled_at: null, decision_actor_id: null, close_after_finish: true, has_result: true }]);
});
