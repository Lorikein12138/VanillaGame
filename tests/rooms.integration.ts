import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import type { MyRoom, MyRoomsPage, RoomView } from '../src/shared/platform.ts';
import { createGameCatalog } from '../src/server/games.ts';
import { acquirePresence } from '../src/server/room-automation.ts';
import { roomInviteDigest } from '../src/server/room-invites.ts';
import { createRoomService } from '../src/server/rooms.ts';
import { digestToken, newToken } from '../src/server/security.ts';
import { client, expectError } from './fixtures/room-client.ts';
import { fixtureAdmin, fixtureGame, fixturePlayer, olderFixtureGame, roomFixtureModules, seedFixturePlayer, startRoomFixture } from './fixtures/rooms.ts';

test('room names allow 16 Unicode code points and preserve existing long names', { timeout: 12_000 }, async (t) => {
  const fixture = await startRoomFixture();
  t.after(() => fixture.close());
  const admin = client(fixture.origin);
  const owner = client(fixture.origin);
  assert.equal((await admin.request('/admin/auth/login', 'POST', fixtureAdmin)).status, 200);
  assert.equal((await admin.request(`/admin/games/${fixtureGame.id}`, 'PATCH', { enabled: true })).status, 200);
  await owner.guest();
  const settings = { visibility: 'public', capacity: 2 };
  const create = (name: string) => owner.request('/rooms', 'POST', { gameId: fixtureGame.id, ...settings, name });
  const chinese = '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳';
  await expectError(create(`${chinese}字`), 400, 'INVALID_INPUT');
  await expectError(create('甲\u0000乙'), 400, 'INVALID_INPUT');
  await expectError(create('坏\ud800字'), 400, 'INVALID_INPUT');
  const created = await create(` ${chinese} `);
  assert.equal(created.status, 201);
  const room = await created.json() as RoomView;
  assert.equal(room.name, chinese);
  const legacy = chinese.repeat(2);
  await fixture.pool.query('UPDATE rooms SET name = $2 WHERE id = $1', [room.id, legacy]);
  assert.equal((await (await owner.room(room)).json()).name, legacy);
  assert.equal((await (await owner.request('/rooms')).json()).rooms[0].name, legacy);
  await expectError(owner.action(room, { action: 'settings', ...settings, name: legacy }), 400, 'INVALID_INPUT');
  const supplementary = '🌱'.repeat(16);
  const renamed = await owner.action(room, { action: 'settings', ...settings, name: supplementary });
  assert.equal(renamed.status, 200);
  assert.equal((await renamed.json()).name, supplementary);
});

test('waiting room expiry hides all entry points, preserves reconnects and clears abandoned seats', { timeout: 25_000 }, async (t) => {
  const fixture = await startRoomFixture();
  const { origin, pool } = fixture;
  const abort = new AbortController();
  t.after(async () => { abort.abort(); await fixture.close(); });
  const admin = client(origin);
  const owner = client(origin);
  const visitor = client(origin);
  const ownerPlayer = await owner.guest();
  await visitor.guest();
  assert.equal((await admin.request('/admin/auth/login', 'POST', fixtureAdmin)).status, 200);
  assert.equal((await admin.request(`/admin/games/${fixtureGame.id}`, 'PATCH', { enabled: true })).status, 200);
  const service = createRoomService(pool, await createGameCatalog(pool, roomFixtureModules));
  const create = async (name: string, visibility: 'public' | 'private' = 'public') => {
    const response = await owner.request('/rooms', 'POST', { name, visibility, gameId: fixtureGame.id, capacity: 2 });
    assert.equal(response.status, 201);
    return await response.json() as RoomView;
  };
  const moveDeadline = (room: RoomView, seconds: number) => pool.query(`UPDATE rooms SET waiting_idle_deadline_at =
    statement_timestamp() + $2::integer * interval '1 second' WHERE id = $1`, [room.id, seconds]);
  const hasGrace = async (room: RoomView) => (await pool.query<{ grace: boolean }>(`SELECT waiting_idle_deadline_at
    BETWEEN statement_timestamp() + interval '4 minutes' AND statement_timestamp() + interval '5 minutes 7 seconds' AS grace
    FROM rooms WHERE id = $1`, [room.id])).rows[0].grace;
  const leaseCount = async (room: RoomView) => (await pool.query('SELECT 1 FROM room_presence WHERE room_id = $1', [room.id])).rowCount;
  const expired = await create('离线公开房');
  const privateRoom = await create('离线邀请房', 'private');
  const available = await create('刚创建的房间');
  assert.equal(await hasGrace(available), true);
  assert.equal(await leaseCount(available), 0);
  const { code } = await (await owner.action(privateRoom, { action: 'invite' })).json();
  await moveDeadline(available, 30);
  await moveDeadline(privateRoom, -1);
  await moveDeadline(expired, -1);
  await acquirePresence(pool, expired.id, ownerPlayer.id, randomUUID(), 0);
  assert.equal(await leaseCount(expired), 0, 'an expired room cannot be revived by a delayed heartbeat');

  assert.deepEqual((await (await visitor.request('/rooms')).json()).rooms.map(({ id }: RoomView) => id), [available.id]);
  assert.deepEqual((await (await owner.request('/me/rooms')).json() as MyRoomsPage).rooms.map(({ roomId }) => roomId), [available.id]);
  await expectError(owner.request(`/room-directory/${expired.game.id}/${expired.number}`), 404, 'ROOM_NOT_FOUND');
  await expectError(owner.room(expired), 404, 'ROOM_NOT_FOUND');
  await expectError(owner.action(expired, { action: 'leave' }), 404, 'ROOM_NOT_FOUND');
  await expectError(visitor.request(`/rooms/${expired.id}/join`, 'POST', {}), 404, 'ROOM_NOT_FOUND');
  await expectError(visitor.request('/rooms/join-invite', 'POST', { gameId: fixtureGame.id, number: privateRoom.number, code }), 404, 'INVALID_INVITE');
  const match = await visitor.request('/match', 'POST', { gameId: fixtureGame.id });
  assert.equal(match.status, 200);
  assert.equal((await match.json() as RoomView).id, available.id);
  assert.equal(await hasGrace(available), true, 'a new human holds a seat while opening SSE');

  await moveDeadline(available, 30);
  const reconnect = owner.events(available.id, available.generation, abort.signal);
  assert.equal((await reconnect.next()).value?.data.viewerId, ownerPlayer.id);
  assert.equal(await leaseCount(available), 1, 'waiting games without AI still track human presence');
  assert.equal(await hasGrace(available), true);
  await reconnect.return(undefined);
  assert.equal((await owner.request(`/rooms/${available.id}/join`, 'POST', {})).status, 200);

  // Bound the sweep around work already holding a room lock, and let that work renew the room.
  const renewing = await create('续租锁定的房间');
  await moveDeadline(renewing, -1);
  const lock = await pool.connect();
  try {
    await lock.query('BEGIN');
    await lock.query(`UPDATE rooms SET waiting_idle_deadline_at = clock_timestamp() + interval '5 minutes' WHERE id = $1`, [renewing.id]);
    assert.deepEqual((await service.closeExpiredWaitingRooms()).sort(), [expired.id, privateRoom.id].sort());
    await lock.query('COMMIT');
  } finally {
    await lock.query('ROLLBACK');
    lock.release();
  }
  assert.deepEqual(await service.closeExpiredWaitingRooms(), []);
  assert.equal((await owner.room(renewing)).status, 200);
  assert.deepEqual((await pool.query(`SELECT status, host_id, invitation_digest, revision,
    EXISTS (SELECT 1 FROM room_members WHERE room_id = rooms.id) AS occupied FROM rooms WHERE id = $1`, [privateRoom.id])).rows,
  [{ status: 'closed', host_id: null, invitation_digest: null, revision: privateRoom.revision + 2, occupied: false }]);

  const matchLock = await pool.connect();
  try {
    await matchLock.query('BEGIN');
    const { rows: [locked] } = await matchLock.query('SELECT pg_backend_pid() AS pid FROM rooms WHERE id = $1 FOR UPDATE', [renewing.id]);
    const waitingMatch = visitor.request('/match', 'POST', { gameId: fixtureGame.id });
    for (let attempt = 0; ; attempt++) {
      const result = await pool.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [locked.pid]);
      if (result.rowCount) break;
      assert.ok(attempt < 100, 'quick match should select the candidate and wait for its room lock');
      await setTimeout(20);
    }
    await matchLock.query(`UPDATE rooms SET waiting_idle_deadline_at = clock_timestamp() WHERE id = $1`, [renewing.id]);
    await matchLock.query('COMMIT');
    await expectError(waitingMatch, 404, 'NO_MATCH');
  } finally {
    await matchLock.query('ROLLBACK');
    matchLock.release();
  }

  const restartExpiry = await create('启动时回收的房间');
  await acquirePresence(pool, restartExpiry.id, ownerPlayer.id, randomUUID(), 0);
  assert.equal(await leaseCount(restartExpiry), 1);
  await moveDeadline(restartExpiry, -1);
  await fixture.restart();
  assert.equal((await fixture.pool.query('SELECT status FROM rooms WHERE id = $1', [restartExpiry.id])).rows[0].status, 'closed');
  assert.equal((await fixture.pool.query('SELECT 1 FROM room_presence WHERE room_id = $1', [restartExpiry.id])).rowCount, 0);
});

test('room lifecycle and stream against real PostgreSQL and HTTP', { timeout: 25_000 }, async (t) => {
  const { origin, pool, close } = await startRoomFixture();
  t.after(close);
  const admin = client(origin);
  const owner = client(origin);
  const visitor = client(origin);
  const outside = client(origin);
  const challenger = client(origin);
  const account = client(origin);
  const ownerPlayer = await owner.guest();
  const visitorPlayer = await visitor.guest();
  await outside.guest();
  await challenger.guest();
  const list = () => outside.request('/rooms');
  const create = (visibility: 'public' | 'private', capacity: number, name: string) =>
    owner.request('/rooms', 'POST', { gameId: fixtureGame.id, capacity, name, visibility });
  const action = (actor: ReturnType<typeof client>, room: RoomView, input: object) =>
    actor.request(`/rooms/${room.id}/actions`, 'POST', input);
  const join = (actor: ReturnType<typeof client>, room: RoomView) => actor.request(`/rooms/${room.id}/join`, 'POST', {});
  const match = (actor: ReturnType<typeof client>) => actor.request('/match', 'POST', { gameId: fixtureGame.id });
  const invite = (actor: ReturnType<typeof client>, room: RoomView, code: string) =>
    actor.request('/rooms/join-invite', 'POST', { gameId: room.game.id, number: room.number, code });
  const toggle = (enabled: boolean) => admin.request(`/admin/games/${fixtureGame.id}`, 'PATCH', { enabled });
  const gameDirectory = () => outside.request('/games');
  const perms = (guestCanCreate: boolean, guestCanJoin: boolean) =>
    admin.request('/admin/settings', 'PATCH', { guestCanCreate, guestCanJoin });

  assert.equal((await admin.request('/admin/auth/login', 'POST', fixtureAdmin)).status, 200);
  assert.deepEqual(await (await gameDirectory()).json(), { games: [] });
  await expectError(outside.request('/admin/games'), 401, 'ADMIN_SESSION_REQUIRED');
  await expectError(create('public', 2, '停用时拒绝'), 409, 'GAME_DISABLED');
  await expectError(admin.request('/admin/games/unknown', 'PATCH', { enabled: true }), 404, 'GAME_NOT_FOUND');
  assert.equal((await toggle(true)).status, 200);
  assert.deepEqual(await (await gameDirectory()).json(), { games: [olderFixtureGame, fixtureGame] });

  assert.equal((await perms(false, true)).status, 200);
  await expectError(create('public', 2, '禁止游客建房'), 403, 'GUEST_CREATE_DISABLED');
  await expectError(match(visitor), 404, 'NO_MATCH');
  await seedFixturePlayer(pool);
  assert.equal((await account.request('/auth/login', 'POST', fixturePlayer)).status, 200);
  const accountRoom = await (await account.request('/rooms', 'POST', {
    gameId: fixtureGame.id, visibility: 'public', name: '账号房间', capacity: 2,
  })).json() as RoomView;
  assert.equal((await match(visitor)).status, 200, 'guest joining is independent of guest creating');
  assert.equal((await action(account, accountRoom, { action: 'leave' })).status, 200);
  assert.equal((await visitor.request(`/rooms/${accountRoom.id}`).then((response) => response.json())).hostId, visitorPlayer.id);
  assert.equal((await action(visitor, accountRoom, { action: 'leave' })).status, 200);

  assert.equal((await perms(true, false)).status, 200);
  const privateRoom = await (await create('private', 4, '私密房')).json() as RoomView;
  assert.match(privateRoom.number, /^[A-Z0-9]{16}$/);
  assert.equal(privateRoom.game.version, fixtureGame.version);
  assert.equal(privateRoom.hostId, ownerPlayer.id);
  assert.deepEqual(await (await list()).json(), { rooms: [] });
  await expectError(outside.request(`/rooms/${privateRoom.id}`), 404, 'ROOM_NOT_FOUND');
  await expectError(join(outside, privateRoom), 404, 'ROOM_NOT_FOUND');
  const privateAddress = `/room-directory/${privateRoom.game.id}/${privateRoom.number}`;
  await expectError(outside.request(privateAddress), 404, 'ROOM_NOT_FOUND');
  assert.deepEqual(await (await owner.request(privateAddress)).json(), { kind: 'member', roomId: privateRoom.id });
  const oldCode = newToken();
  await pool.query('UPDATE rooms SET invitation_digest = $2 WHERE id = $1', [privateRoom.id, digestToken(oldCode)]);
  assert.equal((await owner.request('/rooms/join-invite', 'POST', { code: oldCode })).status, 200);
  const firstCode = (await (await action(owner, privateRoom, { action: 'invite' })).json()).code as string;
  const activeCode = (await (await action(owner, privateRoom, { action: 'invite' })).json()).code as string;
  assert.match(activeCode, /^[A-Z0-9]{6}$/);
  assert.notEqual(firstCode, activeCode);
  assert.equal((await pool.query('SELECT invitation_digest FROM rooms WHERE id = $1', [privateRoom.id])).rows[0].invitation_digest, roomInviteDigest(privateRoom.id, activeCode));
  await expectError(visitor.request('/rooms/join-invite', 'POST', { gameId: 'other-game', number: privateRoom.number, code: activeCode }), 404, 'INVALID_INVITE');
  await expectError(invite(visitor, privateRoom, firstCode), 404, 'INVALID_INVITE');
  await expectError(visitor.request('/rooms/join-invite', 'POST', { code: newToken() }), 404, 'INVALID_INVITE');
  await expectError(invite(visitor, privateRoom, activeCode), 403, 'GUEST_JOIN_DISABLED');
  await expectError(match(visitor), 403, 'GUEST_JOIN_DISABLED');
  assert.equal((await join(owner, privateRoom)).status, 200, 'seated guests can reopen their room');

  assert.equal((await perms(true, true)).status, 200);
  await expectError(match(outside), 404, 'NO_MATCH');
  assert.equal((await invite(visitor, privateRoom, activeCode)).status, 200);
  await expectError(action(visitor, privateRoom, { action: 'settings', name: '无权限', visibility: 'public', capacity: 2 }), 403, 'HOST_REQUIRED');
  await expectError(action(owner, privateRoom, { action: 'start' }), 409, 'PLAYERS_NOT_READY');
  assert.equal((await perms(true, false)).status, 200);
  assert.equal((await action(visitor, privateRoom, { action: 'ready', ready: true })).status, 200);
  let updated = await (await action(owner, privateRoom, { action: 'settings', name: '新名称', visibility: 'private', capacity: 4 })).json() as RoomView;
  assert.equal(updated.members[1].ready, true);
  updated = await (await action(owner, privateRoom, { action: 'settings', name: '新名称', visibility: 'private', capacity: 3 })).json() as RoomView;
  assert.equal(updated.members[1].ready, false);
  assert.equal((await action(owner, privateRoom, { action: 'transfer', playerId: visitorPlayer.id })).status, 200);
  await expectError(action(owner, privateRoom, { action: 'invite' }), 403, 'HOST_REQUIRED');
  assert.equal((await action(visitor, privateRoom, { action: 'remove', playerId: ownerPlayer.id })).status, 200);
  await expectError(owner.request(`/rooms/${privateRoom.id}`), 404, 'ROOM_NOT_FOUND');
  assert.equal((await action(visitor, privateRoom, { action: 'leave' })).status, 200);
  await expectError(invite(account, privateRoom, activeCode), 404, 'INVALID_INVITE');

  assert.equal((await perms(true, true)).status, 200);
  const room = await (await create('public', 2, '最后一座')).json() as RoomView;
  assert.notEqual(room.number, privateRoom.number);
  const publicAddress = `/room-directory/${room.game.id}/${room.number}`;
  const summary = await (await client(origin).request(publicAddress)).json();
  assert.equal(summary.kind, 'public');
  assert.equal(summary.room.number, room.number);
  assert.equal((await action(owner, room, { action: 'invite' })).status, 200);
  assert.equal((await pool.query('SELECT invitation_digest FROM rooms WHERE id = $1', [room.id])).rows[0].invitation_digest, null);
  assert.equal((await (await list()).json()).rooms[0].id, room.id);
  const contenders = [visitor, challenger];
  const joins = await Promise.all([join(visitor, room), match(challenger)]);
  assert.equal(joins.filter((response) => response.status === 200).length, 1);
  const winner = contenders[joins.findIndex((response) => response.status === 200)];
  assert.deepEqual(await (await list()).json(), { rooms: [] });
  assert.equal((await (await outside.request(publicAddress)).json()).room.occupied, room.capacity);
  await expectError(join(outside, room), 409, 'ROOM_FULL');
  await expectError(action(owner, room, { action: 'remove', playerId: randomUUID() }), 400, 'INVALID_MEMBER');
  await expectError(action(winner, room, { action: 'start' }), 403, 'HOST_REQUIRED');

  const streamAbort = new AbortController();
  const stream = owner.events(room.id, room.generation, streamAbort.signal);
  t.after(() => streamAbort.abort());
  const first = await stream.next();
  assert.equal(first.value?.event, 'room');
  assert.equal(first.value?.data.members.length, 2);
  await action(winner, room, { action: 'ready', ready: true });
  const readyEvent = await stream.next();
  assert.equal(readyEvent.value?.data.members[1].ready, true);
  await stream.return(undefined);

  const started = await (await action(owner, room, { action: 'start' })).json() as RoomView;
  assert.equal(started.status, 'started');
  await expectError(outside.request(publicAddress), 404, 'ROOM_NOT_FOUND');
  assert.equal((await (await action(owner, room, { action: 'start' })).json()).revision, started.revision);
  await expectError(join(outside, room), 409, 'ROOM_LOCKED');
  await expectError(action(winner, room, { action: 'leave' }), 409, 'ROOM_LOCKED');
  await expectError(action(winner, room, { action: 'ready', ready: false }), 409, 'ROOM_LOCKED');
  assert.deepEqual((await (await join(winner, room)).json()).members, started.members);

  const recovered = owner.events(room.id, room.generation, streamAbort.signal);
  assert.equal((await recovered.next()).value?.data.status, 'started');
  assert.equal((await toggle(false)).status, 200);
  await expectError(owner.request(`/rooms/${room.id}`), 409, 'GAME_DISABLED');
  await expectError(create('public', 2, '停用时拒绝'), 409, 'GAME_DISABLED');
  await expectError(join(outside, room), 409, 'GAME_DISABLED');
  await expectError(match(visitor), 409, 'GAME_DISABLED');
  await expectError(action(owner, room, { action: 'start' }), 409, 'GAME_DISABLED');
  assert.deepEqual(await (await gameDirectory()).json(), { games: [] });
  assert.deepEqual(await (await list()).json(), { rooms: [] });
  assert.equal((await toggle(true)).status, 200);
  const terminal = (await recovered.next()).value;
  assert.equal(terminal?.event, 'terminal');
  assert.equal(terminal?.data.code, 'GAME_DISABLED');
  assert.equal((await recovered.next()).done, true);
  const restored = await (await owner.request(`/rooms/${room.id}`)).json() as RoomView;
  assert.equal(restored.generation, room.generation + 1);
  assert.deepEqual(restored.members, started.members);
});

test('the private room list follows seats, exact game availability and stable keyset pages', { timeout: 25_000 }, async (t) => {
  const fixture = await startRoomFixture();
  t.after(fixture.close);
  const { origin } = fixture;
  const admin = client(origin);
  const owner = client(origin);
  const visitor = client(origin);
  const stranger = client(origin);
  const list = async (actor: typeof owner, cursor?: string) => {
    const response = await actor.request(`/me/rooms${cursor ? `?cursor=${cursor}` : ''}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return await response.json() as MyRoomsPage;
  };
  const entry = (room: RoomView, availability: MyRoom['availability'] = 'available', gameName = fixtureGame.name): MyRoom => ({
    roomId: room.id, roomNumber: room.number, roomName: room.name, gameId: room.game.id, gameName, gameVersion: fixtureGame.version, status: 'waiting', availability,
  });
  const create = async (visibility: 'public' | 'private', name: string) => {
    const response = await owner.request('/rooms', 'POST', { gameId: fixtureGame.id, capacity: 2, visibility, name });
    assert.equal(response.status, 201);
    return await response.json() as RoomView;
  };
  const toggle = async (enabled: boolean) =>
    assert.equal((await admin.request(`/admin/games/${fixtureGame.id}`, 'PATCH', { enabled })).status, 200);

  await expectError(stranger.request('/me/rooms'), 401, 'SESSION_REQUIRED');
  const adminLogin = await admin.request('/admin/auth/login', 'POST', fixtureAdmin);
  assert.equal(adminLogin.status, 200);
  const ownerPlayer = await owner.guest();
  const visitorPlayer = await visitor.guest();
  const strangerPlayer = await stranger.guest();
  await toggle(true);
  const privateRoom = await create('private', '满员私密房');
  const publicRoom = await create('public', '公开等待房');
  const { code } = await (await owner.action(privateRoom, { action: 'invite' })).json();
  assert.equal((await visitor.request('/rooms/join-invite', 'POST', { gameId: privateRoom.game.id, number: privateRoom.number, code })).status, 200);
  assert.deepEqual(await list(visitor), { viewerId: visitorPlayer.id, rooms: [entry(privateRoom)], nextCursor: null });
  assert.deepEqual((await list(owner)).rooms.sort((a, b) => a.roomId.localeCompare(b.roomId)),
    [entry(privateRoom), entry(publicRoom)].sort((a, b) => a.roomId.localeCompare(b.roomId)));
  await expectError(admin.request('/me/rooms'), 401, 'SESSION_REQUIRED');
  assert.deepEqual(await list(stranger), { viewerId: strangerPlayer.id, rooms: [], nextCursor: null });
  assert.deepEqual((await (await stranger.request('/rooms')).json()).rooms.map((room: { id: string }) => room.id), [publicRoom.id]);
  assert.equal((await owner.room(publicRoom)).status, 200);

  await toggle(false);
  assert.deepEqual(await list(visitor), { viewerId: visitorPlayer.id, rooms: [entry(privateRoom, 'disabled')], nextCursor: null });
  await expectError(visitor.room(privateRoom), 409, 'GAME_DISABLED');
  await toggle(true);
  await fixture.restart([{ ...roomFixtureModules[0], summary: { ...olderFixtureGame, default: true } }]);
  assert.deepEqual(await list(visitor), { viewerId: visitorPlayer.id, rooms: [entry(privateRoom, 'version-unavailable', fixtureGame.id)], nextCursor: null });
  await expectError(visitor.room(privateRoom), 409, 'GAME_VERSION_UNAVAILABLE');
  await fixture.restart();
  assert.deepEqual(await list(visitor), { viewerId: visitorPlayer.id, rooms: [entry(privateRoom)], nextCursor: null });
  assert.equal((await owner.action(privateRoom, { action: 'remove', playerId: visitorPlayer.id })).status, 200);
  assert.deepEqual(await list(visitor), { viewerId: visitorPlayer.id, rooms: [], nextCursor: null });
  assert.equal((await owner.action(privateRoom, { action: 'leave' })).status, 200);
  assert.deepEqual(await list(owner), { viewerId: ownerPlayer.id, rooms: [entry(publicRoom)], nextCursor: null });

  const orphanRoom = await create('private', '缺失对局验收房');
  await fixture.pool.query("UPDATE rooms SET status = 'started' WHERE id = $1", [orphanRoom.id]);
  assert.deepEqual((await list(owner)).rooms, [entry(publicRoom)]);

  const ids = [publicRoom.id];
  for (let i = 0; i < 43; i++) ids.push((await create('private', `分页房 ${i}`)).id);
  ids.sort().reverse();
  const first = await list(owner);
  assert.equal(first.viewerId, ownerPlayer.id);
  assert.deepEqual(first.rooms.map((room) => room.roomId), ids.slice(0, 20));
  assert.equal(first.nextCursor, ids[19]);
  for (const id of ids.slice(19, 21)) {
    assert.equal((await owner.request(`/rooms/${id}/actions`, 'POST', { action: 'leave' })).status, 200);
  }
  const second = await list(owner, first.nextCursor!);
  assert.equal(second.viewerId, ownerPlayer.id);
  assert.deepEqual(second.rooms.map((room) => room.roomId), ids.slice(21, 41));
  assert.equal(second.nextCursor, ids[40]);
  const third = await list(owner, second.nextCursor!);
  assert.deepEqual(third.rooms.map((room) => room.roomId), ids.slice(41));
  assert.equal(third.nextCursor, null);
  for (const query of ['cursor=', 'cursor=malformed', `cursor=${'1'.repeat(100)}`, `cursor=${ids[0]}&cursor=${ids[1]}`]) {
    await expectError(owner.request(`/me/rooms?${query}`), 400, 'INVALID_INPUT');
  }
  await fixture.pool.query("UPDATE sessions SET expires_at = now() WHERE principal_id = $1", [ownerPlayer.id]);
  await expectError(owner.request('/me/rooms'), 401, 'SESSION_REQUIRED');
});
