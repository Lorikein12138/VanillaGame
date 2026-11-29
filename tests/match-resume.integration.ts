import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import type { MyRoomsPage, PausedMatch, PlatformSettings, ResumeAction, RoomView, Session } from '../src/shared/platform.ts';
import { clearExpiredMatches } from '../src/server/match-resume.ts';
import { digestToken, newToken } from '../src/server/security.ts';
import { client, expectError } from './fixtures/room-client.ts';
import { fixtureAdmin, fixtureGame, roomFixtureModules, startRoomFixture } from './fixtures/rooms.ts';

type Client = ReturnType<typeof client>;

const resumeActions = ['pause', 'reopen', 'resume', 'rotate-resume-invite'] as const;

function versioned(room: RoomView, action: ResumeAction) {
  return { action, expectedRevision: room.revision, commandId: randomUUID() };
}

function move(room: RoomView) {
  return { action: 'move', expectedRevision: room.revision, commandId: randomUUID(), move: { operation: 'count', step: 1 } };
}

async function body<T>(request: Promise<Response>, status = 200): Promise<T> {
  const response = await request;
  const data = await response.json();
  assert.equal(response.status, status, JSON.stringify(data));
  return data as T;
}

const snapshot = (request: Promise<Response>, status = 200) => body<RoomView>(request, status);
const invitation = (request: Promise<Response>) => body<{ room: RoomView; code: string }>(request);
const list = async (actor: Client) => (await body<{ matches: PausedMatch[] }>(actor.request('/me/paused-matches'))).matches;
const myRooms = async (actor: Client) => (await body<MyRoomsPage>(actor.request('/me/rooms'))).rooms;
const joinInvite = (actor: Client, room: RoomView, code: string) =>
  actor.request('/rooms/join-invite', 'POST', { gameId: room.game.id, number: room.number, code });

function privateView(room: RoomView) {
  assert.ok(room.match);
  const mark = room.match.view.details as { mark: string };
  assert.match(mark.mark, /密签/);
  return mark.mark;
}

function shell(room: RoomView, phase: 'paused' | 'reopening' | 'active', returned: boolean) {
  assert.equal(room.match, undefined);
  assert.equal(room.continuation?.phase, phase);
  assert.equal(room.continuation?.viewerReturned, returned);
  assert.doesNotMatch(JSON.stringify(room), /密签|fixture-server-only|summary|move|invitation_digest/);
}

async function setup(fixture: Awaited<ReturnType<typeof startRoomFixture>>) {
  const admin = client(fixture.origin);
  const owner = client(fixture.origin);
  const early = client(fixture.origin);
  const late = client(fixture.origin);
  const outsider = client(fixture.origin);
  await body<Session>(admin.request('/auth/login', 'POST', fixtureAdmin));
  const [host, earlyPlayer, latePlayer] = await Promise.all([owner.guest(), early.guest(), late.guest(), outsider.guest()]);
  await body(admin.request(`/admin/games/${fixtureGame.id}`, 'PATCH', { enabled: true }));
  return { admin, owner, early, late, outsider, host, earlyPlayer, latePlayer };
}

async function start(owner: Client, seats: Client[]) {
  const room = await snapshot(owner.request('/rooms', 'POST', {
    gameId: fixtureGame.id, name: '续局验收', visibility: 'private', capacity: seats.length + 1,
  }), 201);
  const { code } = await body<{ code: string }>(owner.action(room, { action: 'invite' }));
  for (const seat of seats) {
    await snapshot(joinInvite(seat, room, code));
    await snapshot(seat.action(room, { action: 'ready', ready: true }));
  }
  return { room: await snapshot(owner.action(room, { action: 'start' })), code };
}

test('a persisted match reopens for its original host and returns each seat with the current invitation', { timeout: 25_000 }, async (t) => {
  const fixture = await startRoomFixture();
  const stop = new AbortController();
  t.after(async () => { stop.abort(); await fixture.close(); });
  const { admin, owner, early, late, outsider, host, earlyPlayer, latePlayer } = await setup(fixture);
  const defaults = await body<PlatformSettings>(admin.request('/admin/settings'));
  assert.equal(defaults.pausedMatchHours, 168);
  await expectError(early.request('/admin/settings', 'PATCH', { pausedMatchHours: 1 }), 403, 'ADMIN_REQUIRED');
  for (const hours of [0, 1.5, 721, '24']) {
    await expectError(admin.request('/admin/settings', 'PATCH', { pausedMatchHours: hours }), 400, 'INVALID_INPUT');
  }
  await body(admin.request('/admin/settings', 'PATCH', { pausedMatchHours: 1 }));
  await body(admin.request('/admin/settings', 'PATCH', { smtp: {
    enabled: true, host: 'mail.example.com', port: 587, tls: 'starttls', username: '', sender: 'game@example.com',
  } }));
  const login = { email: 'resume-seat@example.com', password: 'resume-account-test-password' };
  await body(late.request('/auth/register', 'POST', { ...login, displayName: '续局账号' }), 202);
  const verification = new URL(fixture.outbox.at(-1)!.text.split('\n').at(-1)!);
  const token = new URLSearchParams(verification.hash.slice(1)).get('token');
  const upgraded = await body<Session>(late.request('/auth/verify-email', 'POST', { token, password: login.password }));
  assert.equal(upgraded.player?.id, latePlayer.id);
  const lateOtherBrowser = client(fixture.origin);
  assert.equal((await body<Session>(lateOtherBrowser.request('/auth/login', 'POST', login))).player?.id, latePlayer.id);

  const { room, code: firstRoomCode } = await start(owner, [late, early]);
  const activeEntry = {
    roomId: room.id, roomNumber: room.number, roomName: room.name, gameId: room.game.id, gameName: room.game.name, gameVersion: room.game.version,
    status: 'active', availability: 'available',
  };
  assert.deepEqual(await myRooms(owner), [activeEntry]);
  assert.deepEqual(await myRooms(lateOtherBrowser), [activeEntry]);
  assert.deepEqual(await myRooms(outsider), []);
  const played = await snapshot(owner.action(room, move(room)));
  const ownMark = privateView(played);
  const lateMark = privateView(await snapshot(late.room(room)));
  assert.doesNotMatch(JSON.stringify(played), new RegExp(lateMark));
  const stream = early.events(room.id, room.generation, stop.signal);
  assert.equal((await stream.next()).value?.event, 'room');

  for (const action of resumeActions) {
    await expectError(early.action(room, versioned(played, action)), 403, 'HOST_REQUIRED');
    await expectError(admin.action(room, versioned(played, action)), 404, 'ROOM_NOT_FOUND');
  }
  const pause = versioned(played, 'pause');
  const [paused, replayedPause] = await Promise.all([0, 1].map(() => snapshot(owner.action(room, pause))));
  assert.deepEqual(paused, replayedPause);
  shell(paused, 'paused', true);
  assert.equal(paused.pauseEpoch, 1);
  assert.equal(paused.revision, played.revision + 1);
  assert.deepEqual(paused.members, played.members);
  assert.deepEqual(paused.continuation?.returned, [host.id]);
  assert.equal(paused.continuation?.inviteRevision, undefined);
  assert.ok(paused.continuation?.deadline);
  const { rows: [expires] } = await fixture.pool.query(`SELECT EXTRACT(epoch FROM (pause_expires_at - clock_timestamp()))::int AS seconds
    FROM matches WHERE room_id = $1`, [room.id]);
  assert.ok(expires.seconds > 3500 && expires.seconds <= 3600);
  assert.equal((await stream.next()).value?.data.code, 'MATCH_EPOCH_CHANGED');
  assert.equal((await stream.next()).done, true);
  await expectError(early.action(room, move(paused)), 409, 'MATCH_NOT_ACTIVE');
  await expectError(joinInvite(late, room, firstRoomCode), 404, 'INVALID_INVITE');
  await expectError(owner.action(room, { ...pause, action: 'reopen' }), 409, 'COMMAND_ID_REUSED');
  await expectError(owner.action(room, versioned(played, 'reopen')), 409, 'STALE_REVISION');
  shell(await snapshot(owner.action(room, { action: 'start' })), 'paused', true);
  shell(await snapshot(early.room(room)), 'paused', false);
  const direct = await snapshot(late.request(`/rooms/${room.id}/join`, 'POST', {}));
  shell(direct, 'paused', false);
  assert.equal((await list(owner))[0].deadline, paused.continuation.deadline);
  assert.deepEqual(await list(early), []);
  assert.deepEqual(await list(admin), []);
  assert.deepEqual(await myRooms(owner), []);
  assert.deepEqual(await myRooms(lateOtherBrowser), []);
  await expectError(client(fixture.origin).request('/me/paused-matches'), 401, 'SESSION_REQUIRED');

  await body(admin.request(`/admin/games/${fixtureGame.id}`, 'PATCH', { enabled: false }));
  assert.equal((await list(owner))[0].available, false);
  await expectError(owner.action(room, versioned(paused, 'reopen')), 409, 'GAME_DISABLED');
  await body(admin.request(`/admin/games/${fixtureGame.id}`, 'PATCH', { enabled: true }));
  await fixture.restart([]);
  const [unavailable] = await list(owner);
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.gameVersion, room.game.version);
  await expectError(owner.room(room), 409, 'GAME_VERSION_UNAVAILABLE');
  await fixture.restart();
  assert.ok((await list(owner))[0].available);
  const disabledGeneration = owner.events(room.id, room.generation, stop.signal, paused.pauseEpoch);
  assert.equal((await disabledGeneration.next()).value?.data.code, 'GAME_DISABLED');
  assert.equal((await disabledGeneration.next()).done, true);

  await body(admin.request('/admin/settings', 'PATCH', { guestCanJoin: false, pausedMatchHours: 720 }));
  const reopen = versioned(paused, 'reopen');
  const reopened = await invitation(owner.action(room, reopen));
  shell(reopened.room, 'reopening', true);
  assert.equal(reopened.room.continuation?.inviteRevision, reopened.room.revision);
  assert.equal(reopened.room.continuation?.deadline, paused.continuation.deadline);
  assert.deepEqual(await snapshot(owner.action(room, reopen)), reopened.room);
  const rotate = versioned(reopened.room, 'rotate-resume-invite');
  const rotated = await invitation(owner.action(room, rotate));
  assert.equal(rotated.room.continuation?.inviteRevision, rotated.room.revision);
  assert.deepEqual(await snapshot(owner.action(room, rotate)), rotated.room);
  await expectError(joinInvite(early, room, reopened.code), 404, 'INVALID_INVITE');
  await expectError(joinInvite(outsider, room, rotated.code), 404, 'INVALID_INVITE');
  const earlyReturned = await snapshot(joinInvite(early, room, rotated.code));
  shell(earlyReturned, 'reopening', true);
  assert.equal(earlyReturned.continuation?.inviteRevision, undefined);
  assert.equal((await snapshot(owner.room(room))).continuation?.inviteRevision, rotated.room.revision);
  assert.deepEqual(earlyReturned.continuation?.returned, [host.id, earlyPlayer.id]);
  assert.deepEqual(await myRooms(early), []);
  assert.deepEqual(await snapshot(joinInvite(early, room, rotated.code)), earlyReturned);
  const currentStream = lateOtherBrowser.events(room.id, rotated.room.generation, stop.signal, rotated.room.pauseEpoch);
  const firstEvent = (await currentStream.next()).value;
  assert.equal(firstEvent?.event, 'room');
  shell(firstEvent?.data, 'reopening', false);

  const continued = await snapshot(owner.action(room, versioned(earlyReturned, 'resume')));
  assert.equal(continued.continuation?.deadline, null);
  assert.equal(continued.continuation?.inviteRevision, rotated.room.revision);
  assert.equal(privateView(continued), ownMark);
  assert.match(continued.match!.view.summary, /计数 1.*等待其他玩家/);
  await expectError(owner.action(room, move(continued)), 409, 'INVALID_MOVE');
  await expectError(lateOtherBrowser.action(room, move(continued)), 409, 'MATCH_RETURN_REQUIRED');
  shell((await currentStream.next()).value?.data, 'active', false);
  assert.deepEqual(await list(owner), []);
  assert.deepEqual(await myRooms(owner), [activeEntry]);
  assert.deepEqual(await myRooms(early), [activeEntry]);
  assert.deepEqual(await myRooms(lateOtherBrowser), []);
  assert.equal(privateView(await snapshot(joinInvite(lateOtherBrowser, room, rotated.code))), lateMark);
  assert.deepEqual(await myRooms(lateOtherBrowser), [activeEntry]);
  const resumedEvent = (await currentStream.next()).value;
  assert.equal(resumedEvent?.event, 'room');
  assert.equal(privateView(resumedEvent?.data), lateMark);
  await currentStream.return(undefined);
  assert.deepEqual(await snapshot(lateOtherBrowser.room(room)), resumedEvent?.data);

  const next = await snapshot(lateOtherBrowser.action(room, move(resumedEvent?.data)));
  const secondPause = await snapshot(owner.action(room, versioned(next, 'pause')));
  assert.equal(secondPause.pauseEpoch, 2);
  assert.equal(secondPause.continuation?.inviteRevision, undefined);
  const secondDeadline = secondPause.continuation?.deadline;
  assert.ok(new Date(secondDeadline!).valueOf() > Date.now() + 719 * 3_600_000);
  await expectError(joinInvite(early, room, rotated.code), 404, 'INVALID_INVITE');
  assert.deepEqual(await snapshot(owner.action(room, pause)), secondPause);
  const second = await invitation(owner.action(room, versioned(secondPause, 'reopen')));
  const [continueSecond, returnSecond] = await Promise.all([
    owner.action(room, versioned(second.room, 'resume')),
    snapshot(joinInvite(early, room, second.code)),
  ]);
  if (continueSecond.status === 409) {
    await expectError(Promise.resolve(continueSecond), 409, 'STALE_REVISION');
    await snapshot(owner.action(room, versioned(returnSecond, 'resume')));
  } else await snapshot(Promise.resolve(continueSecond));
  const roamed = await snapshot(owner.room(room));
  assert.equal(roamed.pauseEpoch, 2);
  assert.deepEqual(roamed.continuation?.returned, [host.id, earlyPlayer.id]);
  const finished = await snapshot(early.action(room, move(roamed)));
  assert.equal(finished.match?.status, 'finished');
  assert.equal((await snapshot(owner.room(room))).continuation?.inviteRevision, undefined);
  assert.equal((await fixture.pool.query('SELECT 1 FROM match_results')).rowCount, 1);
  assert.equal((await fixture.pool.query('SELECT 1 FROM result_players')).rowCount, 1);
  assert.equal((await snapshot(late.room(room))).match, undefined);
  await expectError(joinInvite(late, room, second.code), 404, 'INVALID_INVITE');
});

test('a resume waiting on the room lock respects the DB cutoff and startup clears expired rooms without results', { timeout: 25_000 }, async (t) => {
  const fixture = await startRoomFixture();
  t.after(() => fixture.close());
  const { owner, early } = await setup(fixture);
  const { room } = await start(owner, [early]);
  const paused = await snapshot(owner.action(room, versioned(room, 'pause')));
  const reopened = await invitation(owner.action(room, versioned(paused, 'reopen')));
  const lock = await fixture.pool.connect();
  let resume: Promise<Response>;
  try {
    await lock.query('BEGIN');
    await lock.query('SELECT id FROM rooms WHERE id = $1 FOR UPDATE', [room.id]);
    await lock.query(`UPDATE matches SET pause_expires_at = clock_timestamp() + interval '100 milliseconds' WHERE room_id = $1`, [room.id]);
    resume = owner.action(room, versioned(reopened.room, 'resume'));
    await setTimeout(200);
    assert.deepEqual(await clearExpiredMatches(fixture.pool), []);
    await lock.query('COMMIT');
  } catch (error) {
    await lock.query('ROLLBACK');
    throw error;
  } finally {
    lock.release();
  }
  await expectError(resume, 410, 'MATCH_RESUME_EXPIRED');
  await expectError(early.room(room), 410, 'MATCH_RESUME_EXPIRED');
  await expectError(joinInvite(early, room, reopened.code), 404, 'INVALID_INVITE');
  assert.deepEqual(await list(owner), []);
  const active = (await start(owner, [early])).room;
  const settled = await snapshot(early.action(active, move(await snapshot(owner.action(active, move(active))))));
  const finishingId = settled.match?.id;
  const other = (await start(owner, [early])).room;
  const otherPaused = await snapshot(owner.action(other, versioned(other, 'pause')));
  const otherReopened = await invitation(owner.action(other, versioned(otherPaused, 'reopen')));
  await snapshot(owner.action(other, versioned(otherReopened.room, 'resume')));
  await fixture.restart();
  for (const table of ['rooms', 'matches', 'room_members']) {
    const column = table === 'rooms' ? 'id' : 'room_id';
    assert.equal((await fixture.pool.query(`SELECT 1 FROM ${table} WHERE ${column} = $1`, [room.id])).rowCount, 0);
  }
  assert.equal((await fixture.pool.query('SELECT 1 FROM match_commands WHERE match_id = $1', [room.match?.id])).rowCount, 0);
  assert.deepEqual((await fixture.pool.query('SELECT match_id FROM match_results')).rows, [{ match_id: finishingId }]);
  assert.equal((await fixture.pool.query('SELECT 1 FROM result_players')).rowCount, 0);
  await expectError(owner.room(room), 404, 'ROOM_NOT_FOUND');
  assert.equal((await snapshot(owner.room(other))).match?.status, 'active');
  assert.equal((await snapshot(early.room(active))).match?.status, 'finished');
});

test('public reopening returns only original seats without issuing a credential', { timeout: 25_000 }, async (t) => {
  const fixture = await startRoomFixture();
  t.after(() => fixture.close());
  const { admin, owner, early, outsider } = await setup(fixture);
  const room = await snapshot(owner.request('/rooms', 'POST', {
    gameId: fixtureGame.id, name: '公开续局', visibility: 'public', capacity: 2,
  }), 201);
  await snapshot(early.request(`/rooms/${room.id}/join`, 'POST', {}));
  await snapshot(early.action(room, { action: 'ready', ready: true }));
  const running = await snapshot(owner.action(room, { action: 'start' }));
  const paused = await snapshot(owner.action(room, versioned(running, 'pause')));
  const returns = (actor: Client) => actor.request(`/rooms/${room.id}/return`, 'POST', {});
  await expectError(returns(early), 404, 'ROOM_NOT_FOUND');
  const reopened = await snapshot(owner.action(room, versioned(paused, 'reopen')));
  assert.equal(reopened.continuation?.phase, 'reopening');
  assert.equal(reopened.continuation?.canRotateInvite, false);
  const { rows: [row] } = await fixture.pool.query('SELECT invitation_digest FROM rooms WHERE id = $1', [room.id]);
  assert.equal(row.invitation_digest, null);
  await expectError(returns(outsider), 404, 'ROOM_NOT_FOUND');
  await body(admin.request('/admin/settings', 'PATCH', { guestCanJoin: false }));
  const returned = await snapshot(returns(early));
  assert.equal(returned.continuation?.viewerReturned, true);
  assert.deepEqual(await snapshot(returns(early)), returned);
});

test('migrates active, finished and legacy started rows from the previous schema', { timeout: 25_000 }, async (t) => {
  const ids = { host: randomUUID(), friend: randomUUID(), active: randomUUID(), finished: randomUUID(), legacy: randomUUID(),
    activeMatch: randomUUID(), finishedMatch: randomUUID(), move: randomUUID() };
  const cookie = newToken();
  const fixture = await startRoomFixture(false, roomFixtureModules, async (pool) => {
    await pool.query('CREATE TABLE schema_migrations (name text PRIMARY KEY, installed_at timestamptz NOT NULL DEFAULT now())');
    for (const name of ['001_foundation.sql', '002_rooms.sql', '003_matches.sql']) {
      await pool.query(await readFile(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
      await pool.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
    }
    await pool.query("INSERT INTO principals (id, kind, display_name) VALUES ($1, 'guest', '原房主'), ($2, 'guest', '原玩家')", [ids.host, ids.friend]);
    await pool.query("INSERT INTO sessions (token_digest, principal_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
      [digestToken(cookie), ids.host]);
    await pool.query('INSERT INTO game_settings (game_id, enabled) VALUES ($1, true)', [fixtureGame.id]);
    const finishedAt = new Date();
    for (const [kind, id] of [['active', ids.active], ['finished', ids.finished], ['legacy', ids.legacy]]) {
      await pool.query(`INSERT INTO rooms (id, game_id, game_version, name, capacity, visibility, host_id, status)
        VALUES ($1, $2, '1', $3, 2, 'private', $4, 'started')`, [id, fixtureGame.id, kind, ids.host]);
      await pool.query('INSERT INTO room_members (room_id, principal_id, seat) VALUES ($1, $2, 1), ($1, $3, 2)', [id, ids.host, ids.friend]);
      if (kind !== 'legacy') {
        const matchId = kind === 'active' ? ids.activeMatch : ids.finishedMatch;
        const state = { count: kind === 'active' ? 1 : 2, marks: ['密签 1-migrated', '密签 2-migrated'], serverOnly: 'fixture-server-only' };
        const results = Object.fromEntries([[ids.host, 'loss'], [ids.friend, 'win']].map(([player, outcome]) =>
          [player, { outcome, recordLocally: true }]));
        await pool.query(`INSERT INTO matches (id, room_id, host_id, state, created_at, finished_at, seat_results)
          VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb)`, [matchId, id, ids.host, state, finishedAt,
          kind === 'finished' ? finishedAt : null, kind === 'finished' ? results : null]);
      }
    }
    await pool.query('INSERT INTO match_results (match_id, game_id, game_name, finished_at) VALUES ($1, $2, $3, $4)',
      [ids.finishedMatch, fixtureGame.id, fixtureGame.name, finishedAt]);
    await pool.query('INSERT INTO match_commands (match_id, principal_id, command_id, expected_revision, move) VALUES ($1, $2, $3, 1, $4)',
      [ids.activeMatch, ids.host, ids.move, { operation: 'count', step: 1 }]);
  });
  t.after(() => fixture.close());
  const request = (id: string) => fetch(`${fixture.origin}/api/rooms/${id}`, { headers: { cookie: `vanillagame=${cookie}` } });
  const active = await snapshot(request(ids.active));
  assert.equal(active.pauseEpoch, 0);
  assert.equal(active.game.version, '1');
  assert.equal(active.match?.status, 'active');
  assert.equal(privateView(active), '密签 1-migrated');
  const finished = await snapshot(request(ids.finished));
  assert.equal(finished.pauseEpoch, 0);
  assert.equal(finished.match?.status, 'finished');
  assert.equal(privateView(finished), '密签 1-migrated');
  const legacy = await snapshot(request(ids.legacy));
  assert.equal(new Set([active.number, finished.number, legacy.number]).size, 3);
  for (const { number } of [active, finished, legacy]) assert.match(number, /^[A-Z0-9]{16}$/);
  assert.equal(legacy.pauseEpoch, 0);
  assert.equal(legacy.status, 'started');
  assert.equal(legacy.match, undefined);
  assert.equal(legacy.continuation, undefined);
  assert.deepEqual(await body<MyRoomsPage>(fetch(`${fixture.origin}/api/me/rooms`, { headers: { cookie: `vanillagame=${cookie}` } })), {
    viewerId: ids.host,
    rooms: [{ roomId: ids.active, roomNumber: active.number, roomName: 'active', gameId: fixtureGame.id, gameName: fixtureGame.name, gameVersion: '1', status: 'active', availability: 'available' }],
    nextCursor: null,
  });
  assert.deepEqual((await fixture.pool.query('SELECT action FROM match_commands WHERE command_id = $1', [ids.move])).rows, [{ action: 'move' }]);
});
