import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import type { JsonValue, RoomView } from '../src/shared/platform.ts';
import type { RiskTable } from '../src/shared/risk-300.ts';
import { riskGame } from '../src/shared/risk-300.ts';
import { client, expectError } from './fixtures/room-client.ts';
import { fixtureAdmin, startRoomFixture } from './fixtures/rooms.ts';

type Client = ReturnType<typeof client>;
type Fixture = Awaited<ReturnType<typeof startRoomFixture>>;
const table = (room: RoomView) => room.match?.view.details as unknown as RiskTable;
const clock = (room: RoomView) => room.match?.status === 'active' ? room.match.decision : undefined;
const move = (room: RoomView, action: JsonValue) => ({
  action: 'move', commandId: randomUUID(), expectedRevision: room.revision, move: action,
});
const resumeAction = (room: RoomView, action: string) => ({
  action, commandId: randomUUID(), expectedRevision: room.revision,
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

async function configuredRoom(fixture: Fixture) {
  const admin = client(fixture.origin);
  assert.equal((await admin.request('/auth/login', 'POST', fixtureAdmin)).status, 200);
  assert.equal((await admin.request(`/admin/games/${riskGame.id}`, 'PATCH', { enabled: true })).status, 200);
  const owner = client(fixture.origin);
  await owner.guest();
  const room = await snapshot(owner.request('/rooms', 'POST', {
    gameId: riskGame.id, name: '险点练习', visibility: 'public', capacity: 2,
  }), 201);
  return { owner, room };
}

function openEvents(actor: Client, room: RoomView) {
  const controller = new AbortController();
  const stream = actor.events(room.id, room.generation, controller.signal, room.pauseEpoch);
  return {
    open: () => stream.next(),
    async close() {
      controller.abort();
      await stream.return(undefined).catch(() => {});
    },
  };
}

test('one human can play with an AI seat and target selection gets its own authoritative deadline', { timeout: 25_000 }, async (t) => {
  const fixture = await startRoomFixture(false, 'registered');
  const streams: ReturnType<typeof openEvents>[] = [];
  t.after(async () => {
    await Promise.all(streams.map((stream) => stream.close()));
    fixture.app.server.closeAllConnections();
    await fixture.close();
  });
  const { owner, room } = await configuredRoom(fixture);
  const added = await snapshot(owner.action(room, { action: 'add-bot' }));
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

  const paused = await snapshot(owner.action(pending, resumeAction(pending, 'pause')));
  assert.equal(paused.match, undefined);
  assert.ok(paused.continuation?.returned.includes(bot.id));
  const pausedClock = await fixture.pool.query('SELECT decision_deadline_at, decision_remaining_ms FROM matches WHERE room_id = $1', [room.id]);
  assert.equal(pausedClock.rows[0].decision_deadline_at, null);
  assert.ok(pausedClock.rows[0].decision_remaining_ms > 0);
  await setTimeout(450);
  assert.equal((await snapshot(owner.room(room))).revision, paused.revision);
  const reopened = await snapshot(owner.action(paused, resumeAction(paused, 'reopen')));
  const afterPause = openEvents(owner, reopened);
  streams.push(afterPause);
  await afterPause.open();
  const resumed = await snapshot(owner.action(reopened, resumeAction(reopened, 'resume')));
  assert.equal(table(resumed).pending, 'bomb');
  const resumedTime = Date.parse(clock(resumed)!.deadline) - Date.now();
  assert.ok(resumedTime > 0 && resumedTime <= pausedClock.rows[0].decision_remaining_ms + 50);
  assert.ok(clock(resumed)!.remainingMs! > 0 && clock(resumed)!.remainingMs! <= pausedClock.rows[0].decision_remaining_ms);

  await fixture.pool.query("UPDATE matches SET decision_deadline_at = clock_timestamp() - interval '1 second' WHERE room_id = $1", [room.id]);
  const timedOut = await until(() => snapshot(owner.room(room)), (state) => state.revision > resumed.revision);
  assert.equal(table(timedOut).pending, null);
  assert.deepEqual(table(timedOut).seats.find(({ id }) => id === bot.id)?.numbers.includes(10), true);
  assert.ok((await fixture.pool.query(`SELECT 1 FROM match_commands c JOIN matches m ON m.id = c.match_id
    WHERE m.room_id = $1 AND c.principal_id = $2 AND c.move = '{"type":"timeout"}'::jsonb`, [room.id, room.viewerId])).rowCount);
  await until(() => fixture.pool.query(`SELECT 1 FROM match_commands c JOIN matches m ON m.id = c.match_id
    WHERE m.room_id = $1 AND c.principal_id = $2`, [room.id, bot.id]), (result) => Boolean(result.rowCount));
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
  assert.equal((await snapshot(owner.room(room))).revision, started.revision);
  await streams[1].close();
  const controlled = await until(() => snapshot(friend.room(room)), (state) => state.revision > started.revision, 7);
  assert.equal(controlled.revision, started.revision + 1);
  assert.equal(clock(controlled)?.actorId, friendPlayer.id);
  assert.equal(table(controlled).seats.find(({ id }) => id === room.viewerId)?.score, 30);
  await expectError(owner.action(started, move(started, { type: 'draw' })), 409, 'STALE_REVISION');
  const returning = openEvents(owner, controlled);
  streams.push(returning);
  const returned = await returning.open();
  assert.equal((returned.value?.data as RoomView).members.find(({ id }) => id === room.viewerId)?.online, true);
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
  const started = await snapshot(owner.action(ready, { action: 'start' }));
  const { rows: [initial] } = await fixture.pool.query('SELECT state FROM matches WHERE room_id = $1', [room.id]);
  initial.state.current = 1;
  initial.state.players[0].opened = true;
  initial.state.players[1] = { numbers: [8, 9, 10], score: 280, roundPoints: 0, status: 'active', opened: true, shield: false, frozen: false };
  await fixture.pool.query('UPDATE matches SET state = $2, decision_actor_id = $3 WHERE room_id = $1', [room.id, JSON.stringify(initial.state), original.id]);
  const paused = await snapshot(owner.action(started, resumeAction(started, 'pause')));
  const reopened = await snapshot(owner.action(paused, resumeAction(paused, 'reopen')));
  const resumed = await snapshot(owner.action(reopened, resumeAction(reopened, 'resume')));
  assert.equal(clock(resumed)?.actorId, original.id);
  await fixture.pool.query("UPDATE matches SET decision_opened_at = clock_timestamp() - interval '10 seconds' WHERE room_id = $1", [room.id]);
  const finished = await until(() => snapshot(friend.room(room)), (state) => state.match?.status === 'finished');
  assert.equal(finished.continuation?.viewerReturned, false);
  assert.equal(finished.match?.status, 'finished');
  assert.equal(finished.match?.result.outcome, 'win');
  assert.equal(finished.match?.recordLocally, true);
  assert.deepEqual(finished.match?.view.actions, []);
  const outsider = client(fixture.origin);
  await expectError(outsider.room(room), 401, 'SESSION_REQUIRED');
  await outsider.guest();
  await expectError(outsider.room(room), 404, 'ROOM_NOT_FOUND');
});
