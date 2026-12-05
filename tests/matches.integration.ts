import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import type { JsonValue, MyRoomsPage, Player, Results, RoomView, Session } from '../src/shared/platform.ts';
import { client, expectError } from './fixtures/room-client.ts';
import { fixtureAdmin, fixtureGame, fixturePlayer, roomFixtureModules, seedFixturePlayer, startRoomFixture } from './fixtures/rooms.ts';
import { digestToken } from '../src/server/security.ts';

const count = { operation: 'count', step: 1 };
const move = (room: RoomView, payload: JsonValue = count) => ({
  action: 'move', matchId: room.match?.id, expectedRevision: room.revision, commandId: randomUUID(), move: payload,
});

async function snapshot(awaited: Promise<Response>, status = 200): Promise<RoomView> {
  const response = await awaited;
  const raw = await response.text();
  assert.equal(response.status, status, raw);
  assert.doesNotMatch(raw, /fixture-server-only|invitation_digest|"email"|"state"|"seat_results"/);
  return JSON.parse(raw);
}

const exitGame = (actor: ReturnType<typeof client>, room: RoomView) =>
  actor.request(`/rooms/${room.id}/exit-game`, 'POST', { matchId: room.match!.id });

test('migration closes paused and abandoned rooms and keeps recent leases, active and completed data', { timeout: 25_000 }, async (t) => {
  const host = randomUUID();
  const guest = randomUUID();
  const token = 'g'.repeat(43);
  const phases = ['paused', 'reopening', 'active', 'finished'] as const;
  const ids = phases.map(() => ({ room: randomUUID(), match: randomUUID() }));
  const abandonedWaiting = randomUUID();
  const recentlyConnected = randomUUID();
  const state = { count: 0, marks: ['house', 'guest'], serverOnly: 'fixture-server-only' };
  const fixture = await startRoomFixture(false, roomFixtureModules, async (pool) => {
    const names = ['001_foundation', '002_rooms', '003_matches', '004_match_resume', '005_game_options',
      '006_room_member_lookup', '007_room_numbers', '008_game_automation'];
    await pool.query('CREATE TABLE schema_migrations (name text PRIMARY KEY, installed_at timestamptz NOT NULL DEFAULT now())');
    for (const name of names) {
      const migration = name + '.sql';
      await pool.query(await readFile(new URL(`../migrations/${migration}`, import.meta.url), 'utf8'));
      await pool.query('INSERT INTO schema_migrations (name) VALUES ($1)', [migration]);
    }
    await pool.query("INSERT INTO principals (id, kind, display_name) VALUES ($1, 'guest', '房主'), ($2, 'guest', '客人')", [host, guest]);
    await pool.query("INSERT INTO sessions (token_digest, principal_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
      [digestToken(token), guest]);
    await pool.query('INSERT INTO game_settings (game_id, enabled) VALUES ($1, true)', [fixtureGame.id]);
    await pool.query(`INSERT INTO rooms (id, number, game_id, game_version, name, capacity, visibility, host_id, created_at)
      VALUES ($1, 'BBBBBBBBBBBBBBB1', $3, $4, '离线等待房', 2, 'public', $5, now() - interval '1 day'),
        ($2, 'BBBBBBBBBBBBBBB2', $3, $4, '近期连接的等待房', 2, 'public', $5, now() - interval '1 day')`,
    [abandonedWaiting, recentlyConnected, fixtureGame.id, fixtureGame.version, host]);
    await pool.query('INSERT INTO room_members (room_id, principal_id, seat) VALUES ($1, $3, 1), ($2, $3, 1)',
      [abandonedWaiting, recentlyConnected, host]);
    await pool.query(`INSERT INTO room_presence (room_id, principal_id, connection_id, expires_at)
      VALUES ($1, $2, $3, now() - interval '1 minute')`, [recentlyConnected, host, randomUUID()]);
    for (const [index, phase] of phases.entries()) {
      const { room, match } = ids[index];
      const isPaused = phase === 'paused' || phase === 'reopening';
      await pool.query(`INSERT INTO rooms (id, number, game_id, game_version, name, capacity, visibility, host_id, status, invitation_digest)
        VALUES ($1, $2, $3, $4, '升级房', 2, 'private', $5, 'started', $6)`,
      [room, 'A'.repeat(15) + index, fixtureGame.id, fixtureGame.version, host, isPaused ? 'old-' + index : null]);
      await pool.query('INSERT INTO room_members (room_id, principal_id, seat) VALUES ($1, $2, 1), ($1, $3, 2)', [room, host, guest]);
      await pool.query(`INSERT INTO matches (id, room_id, host_id, state, phase, pause_epoch, pause_expires_at)
        VALUES ($1, $2, $3, $4, $5, 1, CASE WHEN $6::boolean THEN now() + interval '1 day' END)`,
      [match, room, host, state, isPaused ? phase : 'active', isPaused]);
      if (phase === 'finished') {
        await pool.query(`UPDATE matches SET finished_at = clock_timestamp(), seat_results = $2 WHERE id = $1`, [match, {
          [host]: { outcome: 'win', recordLocally: true }, [guest]: { outcome: 'loss', recordLocally: true },
        }]);
        await pool.query("INSERT INTO match_results (match_id, game_id, game_name, finished_at) VALUES ($1, $2, '险点300', now())",
          [match, 'risk-300']);
      }
    }
  });
  t.after(() => fixture.close());
  const request = (id: string) => fetch(`${fixture.origin}/api/rooms/${id}`, { headers: { cookie: `vanillagame=${token}` } });
  for (const { room } of ids.slice(0, 2)) {
    assert.deepEqual((await fixture.pool.query('SELECT status, invitation_digest FROM rooms WHERE id = $1', [room])).rows,
      [{ status: 'closed', invitation_digest: null }]);
    await expectError(request(room), 404, 'ROOM_NOT_FOUND');
  }
  const active = await snapshot(request(ids[2].room));
  assert.equal(active.match?.status, 'active');
  assert.equal(active.match.id, ids[2].match);
  assert.deepEqual(active.match.view.details, { mark: 'guest' });
  const finished = await snapshot(request(ids[3].room));
  assert.equal(finished.match?.status, 'finished');
  assert.equal(finished.match.result.gameName, '再探一步');
  assert.equal(finished.members.filter(({ pendingReturn }) => pendingReturn).length, 2);
  assert.deepEqual((await fixture.pool.query(`SELECT status FROM rooms WHERE id IN ($1, $2) ORDER BY number`,
    [abandonedWaiting, recentlyConnected])).rows, [{ status: 'closed' }, { status: 'waiting' }]);
});

test('expiry leaves an active match alone, grants time on return and preserves completed results', { timeout: 25_000 }, async (t) => {
  const fixture = await startRoomFixture();
  t.after(fixture.close);
  const { owner, visitor } = await setupClients(fixture.origin);
  await seedFixturePlayer(fixture.pool);
  assert.equal((await owner.request('/auth/login', 'POST', fixturePlayer)).status, 200);
  const { room } = await waitingRoom(owner, visitor);
  let frame = await snapshot(owner.action(room, { action: 'start' }));
  assert.equal(frame.match?.status, 'active');
  const expire = () => fixture.pool.query(`UPDATE rooms SET waiting_idle_deadline_at = now() - interval '1 day' WHERE id = $1`, [room.id]);
  await expire();
  await fixture.restart();
  assert.equal((await snapshot(owner.room(room))).match?.status, 'active');

  frame = await snapshot(owner.action(room, move(frame)));
  frame = await snapshot(visitor.action(room, move(frame)));
  assert.equal(frame.match?.status, 'finished');
  assert.equal((await snapshot(exitGame(owner, frame))).status, 'waiting');
  assert.equal((await fixture.pool.query(`SELECT waiting_idle_deadline_at > now() + interval '4 minutes' AS fresh
    FROM rooms WHERE id = $1`, [room.id])).rows[0].fresh, true);
  assert.equal((await snapshot(visitor.room(room))).match?.status, 'finished');

  await expire();
  await fixture.restart();
  await expectError(visitor.room(room), 404, 'ROOM_NOT_FOUND');
  assert.deepEqual((await fixture.pool.query('SELECT id FROM matches WHERE room_id = $1', [room.id])).rows, [{ id: frame.match.id }]);
  assert.deepEqual((await fixture.pool.query('SELECT match_id, outcome FROM result_players WHERE match_id = $1', [frame.match.id])).rows,
    [{ match_id: frame.match.id, outcome: 'loss' }]);
});

test('three seats return one at a time, keep their results and start again in the same room', { timeout: 25_000 }, async (t) => {
  const fixture = await startRoomFixture();
  const stop = new AbortController();
  t.after(async () => { stop.abort(); fixture.app.server.closeAllConnections(); await fixture.close(); });
  const { owner, visitor, outsider: third } = await setupClients(fixture.origin);
  const room = await snapshot(owner.request('/rooms', 'POST', {
    gameId: fixtureGame.id, name: '三人验收', visibility: 'public', capacity: 3,
  }), 201);
  for (const member of [visitor, third]) {
    await snapshot(member.request(`/rooms/${room.id}/join`, 'POST', {}));
    await snapshot(member.action(room, { action: 'ready', ready: true }));
  }
  const started = await snapshot(owner.action(room, { action: 'start' }));
  const seats = started.members.map(({ id, seat }) => ({ id, seat }));
  const roomStatusInList = async (actor: typeof owner) => {
    const response = await actor.request('/me/rooms');
    assert.equal(response.status, 200);
    return (await response.json() as MyRoomsPage).rooms.find(({ roomId }) => roomId === room.id)?.status;
  };
  assert.equal(await roomStatusInList(visitor), 'active');
  let frame = started;
  for (const actor of [owner, visitor, third]) frame = await snapshot(actor.action(room, move(frame)));
  assert.equal(frame.match?.status, 'finished');
  assert.equal(await roomStatusInList(visitor), 'finished');
  const stream = third.events(room.id, room.generation, stop.signal);
  assert.equal((await stream.next()).value?.data.match?.status, 'finished');
  const first = await snapshot(exitGame(owner, frame));
  assert.equal(first.status, 'waiting');
  assert.equal(first.match, undefined);
  assert.deepEqual(first.members.map(({ id, seat }) => ({ id, seat })), seats);
  assert.equal(first.members.filter(({ pendingReturn }) => pendingReturn).length, 2);
  assert.equal(await roomStatusInList(owner), 'waiting');
  assert.equal(await roomStatusInList(visitor), 'finished');
  assert.equal((await stream.next()).value?.data.match?.status, 'finished');
  assert.equal((await snapshot(visitor.room(room))).match?.status, 'finished');
  await expectError(owner.action(room, { action: 'start', waitingMatchId: first.waitingMatchId }), 409, 'PLAYERS_RETURNING');
  assert.deepEqual(await snapshot(exitGame(owner, frame)), first);

  const second = await snapshot(exitGame(visitor, frame));
  assert.equal(second.members.filter(({ pendingReturn }) => pendingReturn).length, 1);
  const removed = await snapshot(owner.action(room, { action: 'remove', playerId: second.members[1].id }));
  assert.equal(removed.members.length, 2);
  assert.deepEqual((await snapshot(third.room(room))).match, frame.match);
  await snapshot(visitor.request(`/rooms/${room.id}/join`, 'POST', {}));
  await snapshot(visitor.action(room, { action: 'ready', ready: true }));
  assert.equal((await snapshot(third.room(room))).match?.status, 'finished');
  const last = await snapshot(exitGame(third, frame));
  assert.equal(last.members.some(({ pendingReturn }) => pendingReturn), false);
  await snapshot(third.action(room, { action: 'ready', ready: true }));
  await expectError(owner.action(room, { action: 'start' }), 409, 'WAITING_ROUND_CHANGED');
  await expectError(visitor.action(room, { action: 'leave' }), 409, 'WAITING_ROUND_CHANGED');
  const replay = await snapshot(owner.action(room, { action: 'start', waitingMatchId: last.waitingMatchId }));
  assert.equal(replay.number, frame.number);
  assert.notEqual(replay.match?.id, frame.match?.id);
  await expectError(exitGame(third, frame), 409, 'MATCH_CHANGED');
  await expectError(owner.action(room, move(frame)), 409, 'MATCH_CHANGED');
  assert.deepEqual((await fixture.pool.query('SELECT match_id FROM match_results')).rows, [{ match_id: frame.match?.id }]);
  assert.equal((await fixture.pool.query('SELECT 1 FROM match_commands WHERE match_id = $1', [frame.match?.id])).rowCount, 0);
});

test('waiting host departure transfers the room and an active game cancels when the last human exits', { timeout: 25_000 }, async (t) => {
  const fixture = await startRoomFixture();
  const stop = new AbortController();
  t.after(async () => { stop.abort(); fixture.app.server.closeAllConnections(); await fixture.close(); });
  const { owner, visitor, outsider: third, visitorPlayer, outsiderPlayer } = await setupClients(fixture.origin);
  const fourth = client(fixture.origin);
  const fourthPlayer = await fourth.guest();
  const room = await snapshot(owner.request('/rooms', 'POST', {
    gameId: fixtureGame.id, name: '转让验收', visibility: 'public', capacity: 4,
  }), 201);
  const remaining = [{ id: visitorPlayer.id, member: visitor }, { id: outsiderPlayer.id, member: third }, { id: fourthPlayer.id, member: fourth }];
  for (const { member } of remaining) {
    await snapshot(member.request(`/rooms/${room.id}/join`, 'POST', {}));
    await snapshot(member.action(room, { action: 'ready', ready: true }));
  }
  assert.equal((await owner.action(room, { action: 'leave' })).status, 200);
  const next = await snapshot(visitor.room(room));
  const successor = remaining.find(({ id }) => id === next.hostId)?.member;
  assert.ok(successor);
  const [{ member: retired, id: retiredId }, { member: friend }] = remaining.filter(({ id }) => id !== next.hostId);
  assert.deepEqual(next.members.map(({ seat }) => seat), [2, 3, 4]);
  const waiting = retired.events(room.id, room.generation, stop.signal);
  assert.equal((await waiting.next()).value?.data.status, 'waiting');
  await waiting.return(undefined);
  const active = await snapshot(successor.action(room, { action: 'start' }));
  const stream = friend.events(room.id, room.generation, stop.signal);
  assert.equal((await stream.next()).value?.data.match?.status, 'active');
  assert.deepEqual(await (await exitGame(retired, active)).json(), { left: true });
  assert.equal((await stream.next()).value?.data.match?.status, 'active');
  const retried = retired.events(room.id, room.generation, stop.signal);
  const terminal = (await retried.next()).value;
  assert.equal(terminal?.event, 'terminal');
  assert.equal(terminal?.data.code, 'MATCH_SEAT_EXITED');
  await retried.return(undefined);
  assert.deepEqual((await fixture.pool.query(`SELECT rm.exited_match, EXISTS (
    SELECT 1 FROM room_presence p WHERE p.room_id = rm.room_id AND p.principal_id = rm.principal_id
  ) AS has_lease FROM room_members rm WHERE rm.room_id = $1 AND rm.principal_id = $2`, [room.id, retiredId])).rows,
  [{ exited_match: true, has_lease: false }]);
  assert.deepEqual(await (await exitGame(successor, active)).json(), { left: true });
  assert.equal((await stream.next()).value?.data.match?.status, 'active');
  await expectError(successor.room(room), 409, 'MATCH_HOST_EXITED');
  assert.deepEqual(await (await exitGame(friend, active)).json(), { left: true });
  const cancelled = (await stream.next()).value?.data as RoomView | undefined;
  assert.ok(cancelled?.match?.status === 'cancelled');
  assert.equal('result' in cancelled.match, false);
  assert.deepEqual(cancelled.match.view.actions, []);
  assert.ok(cancelled.match.view.details);
  assert.deepEqual(cancelled.match.ending.participants.map(({ seat }) => seat), [2, 3, 4]);
  assert.ok(Date.parse(cancelled.match.ending.endedAt) >= Date.parse(cancelled.match.ending.startedAt));
  assert.deepEqual(await snapshot(friend.room(room)), cancelled);
  await expectError(owner.room(room), 404, 'ROOM_NOT_FOUND');
  await expectError(owner.request(`/rooms/${room.id}/join`, 'POST', {}), 404, 'ROOM_NOT_FOUND');
  assert.equal((await fixture.pool.query('SELECT 1 FROM match_results')).rowCount, 0);
  assert.deepEqual((await fixture.pool.query('SELECT status, host_id, invitation_digest FROM rooms WHERE id = $1', [room.id])).rows,
    [{ status: 'closed', host_id: null, invitation_digest: null }]);
  assert.deepEqual((await fixture.pool.query('SELECT decision_actor_id, decision_deadline_at FROM matches WHERE id = $1', [active.match!.id])).rows,
    [{ decision_actor_id: null, decision_deadline_at: null }]);
});

test('guest exit revokes old tabs across GET, SSE and moves while a fresh entry can play', { timeout: 25_000 }, async (t) => {
  const fixture = await startRoomFixture();
  const stop = new AbortController();
  t.after(async () => { stop.abort(); fixture.app.server.closeAllConnections(); await fixture.close(); });
  const { owner, visitor } = await setupClients(fixture.origin);
  const { room } = await waitingRoom(owner, visitor);
  const started = await snapshot(owner.action(room, { action: 'start' }));
  const opening = await snapshot(owner.action(room, move(started)));
  const path = `/rooms/${room.id}`;
  const binding = { matchId: started.match!.id, presenceGeneration: 0 };
  const readOldTab = () => visitor.request(`${path}?matchId=${binding.matchId}&presenceGeneration=0`);
  assert.equal((await snapshot(readOldTab())).match?.status, 'active');
  const oldStream = visitor.events(room.id, room.generation, stop.signal, binding);
  assert.equal((await oldStream.next()).value?.event, 'room');
  assert.deepEqual(await (await visitor.request(path + '/exit-game', 'POST', binding)).json(), { left: true });
  const terminal = (await oldStream.next()).value;
  assert.equal(terminal?.event, 'terminal');
  assert.equal(terminal?.data.code, 'MATCH_SEAT_EXITED');
  await expectError(readOldTab(), 409, 'MATCH_SEAT_EXITED');
  const fresh = await snapshot(visitor.room(room));
  assert.equal(fresh.viewerPresenceGeneration, 1);
  assert.equal(fresh.revision, opening.revision + 1);
  await expectError(visitor.action(room, { ...move(fresh), ...binding }), 409, 'MATCH_SEAT_EXITED');
  assert.deepEqual(await (await visitor.request(path + '/exit-game', 'POST', binding)).json(), { left: true });
  const departure = async () => (await fixture.pool.query('SELECT exited_match FROM room_members WHERE room_id = $1 AND principal_id = $2',
    [room.id, fresh.viewerId])).rows[0].exited_match;
  assert.equal(await departure(), true);
  await expectError(visitor.action(room, { ...move(fresh), matchId: undefined, presenceGeneration: fresh.viewerPresenceGeneration }),
    409, 'MATCH_SEAT_EXITED');
  const reentry = visitor.events(room.id, room.generation, stop.signal, { ...binding, presenceGeneration: fresh.viewerPresenceGeneration });
  assert.equal((await reentry.next()).value?.event, 'room');
  assert.equal(await departure(), false);
  const authorized = await snapshot(visitor.action(room, { ...move(fresh), presenceGeneration: fresh.viewerPresenceGeneration }));
  assert.equal(authorized.match?.status, 'finished');
});

async function setupClients(origin: string) {
  const admin = client(origin);
  const owner = client(origin);
  const visitor = client(origin);
  const outsider = client(origin);
  assert.equal((await admin.request('/admin/auth/login', 'POST', fixtureAdmin)).status, 200);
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
    ...game, view(state, actor, seats) {
      const view = game.view(state, actor, seats);
      return { ...view, notices: [{ id: 1, kind: 'private', value: view.details }] };
    }, result(state, seats) {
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
  assert.deepEqual(result.match.view.notices, [{ id: 1, kind: 'private', value: { mark: visitorMark } }]);
  assert.equal(result.match.ending.endedAt, result.match.result.finishedAt);
  assert.ok(Date.parse(result.match.ending.endedAt) >= Date.parse(result.match.ending.startedAt));
  assert.deepEqual(result.match.ending.participants, started.members.map(({ id, name, seat }) => ({
    id, name, seat, isBot: false, outcome: id === visitorPlayer.id ? 'win' : 'loss',
  })));
  assert.equal('decision' in result.match, false);
  const ownerEnded = await snapshot(owner.room(room));
  assert.ok(ownerEnded.match?.status === 'finished');
  checkMark(ownerEnded, ownerMark, visitorMark);
  assert.deepEqual(ownerEnded.match.ending, result.match.ending);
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

  await fixture.pool.query(`UPDATE matches SET seat_results = (
    SELECT jsonb_object_agg(key, value - 'participant') FROM jsonb_each(seat_results)
  ) WHERE id = $1`, [stored.id]);
  checkMark(await snapshot(visitor.room(room)), visitorMark, ownerMark);
  await snapshot(exitGame(owner, ownerEnded));
  const older = (await snapshot(visitor.room(room))).match;
  assert.ok(older?.status === 'finished');
  assert.deepEqual(older.result, result.match.result);
  assert.equal(older.view.details, undefined);
  assert.equal(older.ending.participants.every(({ name, seat }) => Boolean(name) && seat === undefined), true);
});

test('terminal room snapshots report shared wins, draws and completion from persisted outcomes', { timeout: 25_000 }, async (t) => {
  const [oldGame, game] = roomFixtureModules;
  let outcome: 'win' | 'draw' | 'completed' = 'win';
  const fixture = await startRoomFixture(false, [oldGame, {
    ...game, result: (state, seats) => game.result(state, seats)?.map(({ playerId }) => ({ playerId, outcome })) ?? null,
  }]);
  t.after(() => fixture.close());
  const { owner, visitor } = await setupClients(fixture.origin);
  for (const current of ['win', 'draw', 'completed'] as const) {
    outcome = current;
    const { room } = await waitingRoom(owner, visitor);
    const started = await snapshot(owner.action(room, { action: 'start' }));
    const afterFirst = await snapshot(owner.action(room, move(started)));
    const finished = await snapshot(visitor.action(room, move(afterFirst)));
    assert.ok(finished.match?.status === 'finished');
    assert.deepEqual(finished.match.ending.participants.map((participant) => participant.outcome), [current, current]);
    const refreshed = await snapshot(visitor.room(room));
    assert.deepEqual(refreshed.match, finished.match);
  }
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
