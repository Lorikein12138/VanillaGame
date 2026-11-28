import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { RoomView, Session } from '../src/shared/platform.ts';
import { digestToken, newToken } from '../src/server/security.ts';
import { fixtureAdmin, fixtureGame, olderFixtureGame, startRoomFixture } from './fixtures/rooms.ts';

function client(origin: string) {
  let cookie = '';
  async function request(path: string, method = 'GET', body?: object) {
    const response = await fetch(`${origin}/api${path}`, {
      method,
      headers: { origin, cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body && JSON.stringify(body),
    });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';', 1)[0];
    return response;
  }
  async function guest() {
    const response = await request('/auth/guest', 'POST', {});
    assert.equal(response.status, 200);
    return (await response.json() as Session).player!;
  }
  async function* events(id: string, generation: number, signal: AbortSignal) {
    const response = await fetch(`${origin}/api/rooms/${id}/events?generation=${generation}`, {
      headers: { cookie }, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
    let received = '';
    for await (const text of response.body!.pipeThrough(new TextDecoderStream())) {
      received += text;
      let end: number;
      while ((end = received.indexOf('\n\n')) >= 0) {
        const message = received.slice(0, end);
        received = received.slice(end + 2);
        const match = /^event: ([^\n]+)\ndata: (.+)$/.exec(message);
        if (match) yield { event: match[1], data: JSON.parse(match[2]) };
      }
    }
  }
  return { request, guest, events };
}

async function expectError(awaited: Promise<Response>, status: number, code: string) {
  const response = await awaited;
  assert.equal(response.status, status);
  assert.equal((await response.json()).code, code);
}

test('room lifecycle and stream against real PostgreSQL and HTTP', { timeout: 25_000 }, async (t) => {
  const { origin, pool, close } = await startRoomFixture();
  t.after(close);
  const admin = client(origin);
  const owner = client(origin);
  const visitor = client(origin);
  const outside = client(origin);
  const challenger = client(origin);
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
  const invite = (actor: ReturnType<typeof client>, code: string) => actor.request('/rooms/join-invite', 'POST', { code });
  const toggle = (enabled: boolean) => admin.request(`/admin/games/${fixtureGame.id}`, 'PATCH', { enabled });
  const gameDirectory = () => outside.request('/games');
  const perms = (guestCanCreate: boolean, guestCanJoin: boolean) =>
    admin.request('/admin/settings', 'PATCH', { guestCanCreate, guestCanJoin });

  assert.equal((await admin.request('/auth/login', 'POST', fixtureAdmin)).status, 200);
  assert.deepEqual(await (await gameDirectory()).json(), { games: [] });
  await expectError(outside.request('/admin/games'), 403, 'ADMIN_REQUIRED');
  await expectError(create('public', 2, '停用时拒绝'), 409, 'GAME_DISABLED');
  await expectError(admin.request('/admin/games/unknown', 'PATCH', { enabled: true }), 404, 'GAME_NOT_FOUND');
  assert.equal((await toggle(true)).status, 200);
  assert.deepEqual(await (await gameDirectory()).json(), { games: [olderFixtureGame, fixtureGame] });

  assert.equal((await perms(false, true)).status, 200);
  await expectError(create('public', 2, '禁止游客建房'), 403, 'GUEST_CREATE_DISABLED');
  await expectError(match(visitor), 404, 'NO_MATCH');
  const adminRoom = await (await admin.request('/rooms', 'POST', {
    gameId: fixtureGame.id, visibility: 'public', name: '管理员房间', capacity: 2,
  })).json() as RoomView;
  assert.equal((await match(visitor)).status, 200, 'guest joining is independent of guest creating');
  assert.equal((await action(admin, adminRoom, { action: 'leave' })).status, 200);
  assert.equal((await visitor.request(`/rooms/${adminRoom.id}`).then((response) => response.json())).hostId, visitorPlayer.id);
  assert.equal((await action(visitor, adminRoom, { action: 'leave' })).status, 200);

  assert.equal((await perms(true, false)).status, 200);
  const privateRoom = await (await create('private', 4, '私密房')).json() as RoomView;
  assert.equal(privateRoom.game.version, fixtureGame.version);
  assert.equal(privateRoom.hostId, ownerPlayer.id);
  assert.deepEqual(await (await list()).json(), { rooms: [] });
  await expectError(outside.request(`/rooms/${privateRoom.id}`), 404, 'ROOM_NOT_FOUND');
  await expectError(join(outside, privateRoom), 404, 'ROOM_NOT_FOUND');
  const firstCode = (await (await action(owner, privateRoom, { action: 'invite' })).json()).code as string;
  const activeCode = (await (await action(owner, privateRoom, { action: 'invite' })).json()).code as string;
  assert.equal((await pool.query('SELECT invitation_digest FROM rooms WHERE id = $1', [privateRoom.id])).rows[0].invitation_digest, digestToken(activeCode));
  await expectError(invite(visitor, firstCode), 404, 'INVALID_INVITE');
  await expectError(invite(visitor, newToken()), 404, 'INVALID_INVITE');
  await expectError(invite(visitor, activeCode), 403, 'GUEST_JOIN_DISABLED');
  await expectError(match(visitor), 403, 'GUEST_JOIN_DISABLED');
  assert.equal((await join(owner, privateRoom)).status, 200, 'seated guests can reopen their room');

  assert.equal((await perms(true, true)).status, 200);
  await expectError(match(outside), 404, 'NO_MATCH');
  assert.equal((await invite(visitor, activeCode)).status, 200);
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
  await expectError(invite(admin, activeCode), 404, 'INVALID_INVITE');

  assert.equal((await perms(true, true)).status, 200);
  const room = await (await create('public', 2, '最后一座')).json() as RoomView;
  assert.equal((await (await list()).json()).rooms[0].id, room.id);
  const contenders = [visitor, challenger];
  const joins = await Promise.all([join(visitor, room), match(challenger)]);
  assert.equal(joins.filter((response) => response.status === 200).length, 1);
  const winner = contenders[joins.findIndex((response) => response.status === 200)];
  assert.deepEqual(await (await list()).json(), { rooms: [] });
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
