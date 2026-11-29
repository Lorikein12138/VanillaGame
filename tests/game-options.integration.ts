import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import type { GameOptionDefinition, GameOptionValues, ResumeAction, RoomView } from '../src/shared/platform.ts';
import { createGameCatalog } from '../src/server/games.ts';
import { jsonBodyLimit, maxRulesRevision } from '../src/server/schemas.ts';
import { digestToken, newToken } from '../src/server/security.ts';
import { optionGameId, optionModules } from './fixtures/game-options.ts';
import { client, expectError } from './fixtures/room-client.ts';
import { fixtureAdmin, startRoomFixture } from './fixtures/rooms.ts';

const currentDefaults = { hints: false, style: 'quick', rounds: 2 };
const olderDefaults = { hints: true, style: 'classic', rounds: 1 };
const edited = { hints: true, style: 'relaxed', rounds: 8 };

type Client = ReturnType<typeof client>;

async function snapshot(request: Promise<Response>, status = 200): Promise<RoomView> {
  const response = await request;
  assert.equal(response.status, status, await response.clone().text());
  return response.json();
}

async function enable(origin: string) {
  const admin = client(origin);
  assert.equal((await admin.request('/auth/login', 'POST', fixtureAdmin)).status, 200);
  assert.equal((await admin.request(`/admin/games/${optionGameId}`, 'PATCH', { enabled: true })).status, 200);
  return admin;
}

function create(owner: Client, capacity = 2) {
  return snapshot(owner.request('/rooms', 'POST', { gameId: optionGameId, name: '玩法房', visibility: 'public', capacity }), 201);
}

function change(room: RoomView, options: unknown) {
  return { action: 'game-options', expectedRulesRevision: room.rulesRevision, options };
}

function ready(room: RoomView, value = true) {
  return { action: 'ready', expectedRulesRevision: room.rulesRevision, ready: value };
}

function start(room: RoomView) {
  return { action: 'start', expectedRulesRevision: room.rulesRevision };
}

function continuation(room: RoomView, action: ResumeAction) {
  return { action, commandId: randomUUID(), expectedRevision: room.revision };
}

test('registers exact-version option metadata and validates complete host saves', { timeout: 25_000 }, async (t) => {
  const modules = optionModules();
  const fixture = await startRoomFixture(false, modules);
  t.after(() => fixture.close());
  const admin = await enable(fixture.origin);
  const owner = client(fixture.origin);
  const member = client(fixture.origin);
  const outsider = client(fixture.origin);
  const [host, guest] = await Promise.all([owner.guest(), member.guest(), outsider.guest()]);
  const room = await create(owner);
  assert.equal(room.rulesRevision, 1);
  assert.deepEqual(room.gameOptions?.values, currentDefaults);
  assert.deepEqual(room.gameOptions?.definitions.map(({ key }) => key), ['hints', 'style', 'rounds']);
  assert.deepEqual((await fixture.pool.query('SELECT game_options FROM rooms WHERE id = $1', [room.id])).rows[0].game_options, currentDefaults);
  for (const [requester, path] of [[outsider, '/games'], [outsider, '/rooms'], [admin, '/admin/games']] as const) {
    const response = await requester.request(path);
    assert.equal(response.status, 200);
    assert.doesNotMatch(await response.text(), /gameOptions|rulesRevision|奖励轮数/);
  }

  const definitions = modules[1].options!;
  for (const input of [
    [definitions[0], definitions[0]],
    [{ ...definitions[0], key: 'constructor' }],
    [{ ...definitions[0], label: '  ' }],
    [{ ...definitions[0], default: 'false' }],
    [{ ...definitions[1], default: 'unknown' }],
    [{ ...definitions[1], choices: [{ value: 'quick', label: '快速' }, { value: 'quick', label: '重复' }] }],
    [{ ...definitions[2], min: 10, max: 9 }],
  ]) {
    await assert.rejects(createGameCatalog(fixture.pool, [modules[0], { ...modules[1], options: input as GameOptionDefinition[] }]), /Invalid game options/);
  }
  const joined = await snapshot(member.request(`/rooms/${room.id}/join`, 'POST', {}));
  assert.deepEqual(joined.gameOptions, room.gameOptions);
  await expectError(outsider.action(room, change(room, edited)), 404, 'ROOM_NOT_FOUND');
  await expectError(member.action(room, change(room, edited)), 403, 'HOST_REQUIRED');
  for (const options of [null, [], 'quick', {}, { ...edited, extra: true }, { ...edited, toString: 5 }, { ...edited, hints: 1 },
    { ...edited, rounds: null }, { ...edited, rounds: '8' }, { ...edited, rounds: 1.25 }, { ...edited, rounds: -1 },
    { ...edited, rounds: 13 }, { ...edited, rounds: Number.MAX_SAFE_INTEGER + 1 }, { ...edited, style: 'classic' }]) {
    await expectError(owner.action(room, change(room, options)), 400, 'INVALID_GAME_OPTIONS');
  }
  await expectError(owner.action(room, { ...change(room, edited), unknown: 1 }), 400, 'INVALID_INPUT');
  await expectError(owner.action(room, change(room, { ...edited, extra: 'x'.repeat(8200) })), 413, 'INVALID_REQUEST');
  await expectError(member.action(room, { action: 'ready', ready: true }), 409, 'STALE_RULES');
  await expectError(owner.action(room, { action: 'start' }), 409, 'STALE_RULES');

  await snapshot(owner.action(room, ready(room)));
  const readyRoom = await snapshot(member.action(room, ready(room)));
  const named = await snapshot(owner.action(room, { action: 'settings', name: '新房名', visibility: 'private', capacity: 2 }));
  assert.equal(named.rulesRevision, readyRoom.rulesRevision);
  assert.ok(named.members.every(({ ready }) => ready));
  assert.deepEqual(named.gameOptions, room.gameOptions);
  assert.equal((await owner.action(room, { action: 'invite' })).status, 200);
  assert.equal((await snapshot(owner.room(room))).rulesRevision, room.rulesRevision);
  const transferred = await snapshot(owner.action(room, { action: 'transfer', playerId: guest.id }));
  assert.equal(transferred.rulesRevision, room.rulesRevision);
  assert.equal(transferred.hostId, guest.id);
  await snapshot(member.action(room, { action: 'transfer', playerId: host.id }));

  const stop = new AbortController();
  t.after(() => stop.abort());
  const stream = member.events(room.id, room.generation, stop.signal);
  const before = (await stream.next()).value?.data as RoomView;
  assert.equal(before.rulesRevision, room.rulesRevision);
  assert.ok(before.members.every(({ ready }) => ready));
  const saved = await snapshot(owner.action(room, change(room, edited)));
  assert.equal(saved.revision, before.revision + 1);
  assert.equal(saved.rulesRevision, before.rulesRevision + 1);
  assert.deepEqual(saved.gameOptions?.values, edited);
  assert.ok(saved.members.every(({ ready }) => !ready));
  const event = (await stream.next()).value;
  assert.equal(event?.event, 'room');
  assert.deepEqual(event?.data, { ...saved, viewerId: guest.id });
  await stream.return(undefined);

  const duplicate = await snapshot(owner.action(room, change(room, { rounds: 8, style: 'relaxed', hints: true })));
  assert.deepEqual(duplicate, saved);
  await expectError(owner.action(room, change(room, currentDefaults)), 409, 'STALE_RULES');
  await expectError(member.action(room, ready(room)), 409, 'STALE_RULES');
  await expectError(owner.action(room, start(room)), 409, 'STALE_RULES');
  await snapshot(member.action(room, ready(saved)));
  const cancelled = await snapshot(member.action(room, ready(room, false)));
  assert.equal(cancelled.members.find(({ id }) => id === guest.id)?.ready, false);
  await snapshot(member.action(room, ready(saved)));
  const resized = await snapshot(owner.action(room, { action: 'settings', name: '新房名', visibility: 'private', capacity: 3 }));
  assert.equal(resized.rulesRevision, saved.rulesRevision + 1);
  assert.deepEqual(resized.gameOptions?.values, edited);
  assert.ok(resized.members.every(({ ready }) => !ready));
  await expectError(member.action(room, ready(saved)), 409, 'STALE_RULES');
  await snapshot(member.action(room, ready(resized)));
  const started = await snapshot(owner.action(room, start(resized)));
  assert.equal(started.status, 'started');
  assert.deepEqual(started.match?.view.details, { ...edited, restores: 0 });
  assert.deepEqual(await snapshot(owner.action(room, start(room))), started);
  await expectError(owner.action(room, change(started, currentDefaults)), 409, 'ROOM_LOCKED');
  await admin.request(`/admin/games/${optionGameId}`, 'PATCH', { enabled: false });
  await expectError(owner.action(room, change(started, currentDefaults)), 409, 'GAME_DISABLED');
});

test('rejects an unsavable option schema and accepts the largest legal JSON save', { timeout: 25_000 }, async (t) => {
  const longChoice = 'x'.repeat(120);
  const min = Number.MIN_SAFE_INTEGER;
  const definitions: GameOptionDefinition[] = [
    { key: 'style', label: '节奏', type: 'enum', default: 'short', choices: [
      { value: 'short', label: '短' }, { value: longChoice, label: '长' },
    ] },
    { key: 'rounds', label: '轮数', type: 'integer', default: 0, min, max: 10 },
  ];
  const longest: Record<string, GameOptionValues[string]> = { style: longChoice, rounds: min };
  for (let index = 0; index < 61; index++) {
    const key = `toggle-${index}`.padEnd(120, 'x');
    definitions.push({ key, label: key, type: 'boolean', default: true });
    longest[key] = false;
  }
  const roomRevision = maxRulesRevision - 1;
  const payload = { action: 'game-options', expectedRulesRevision: roomRevision, options: longest };
  const key = 'z'.repeat(jsonBodyLimit - Buffer.byteLength(JSON.stringify(payload)) - ',"":false'.length);
  const last: GameOptionDefinition = { key, label: '末项', type: 'boolean', default: true };
  longest[key] = false;
  assert.equal(Buffer.byteLength(JSON.stringify(payload)), jsonBodyLimit);

  const [old, current] = optionModules();
  const fixture = await startRoomFixture(false, [old, { ...current, options: [...definitions, last] }]);
  t.after(() => fixture.close());
  await assert.rejects(createGameCatalog(fixture.pool, [old, {
    ...current, options: [...definitions, { ...last, key: `${key}z` }],
  }]), /save exceeds 8192 bytes/);
  await enable(fixture.origin);
  const owner = client(fixture.origin);
  await owner.guest();
  const room = await create(owner);
  await fixture.pool.query('UPDATE rooms SET rules_revision = $2 WHERE id = $1', [room.id, roomRevision]);
  const saved = await snapshot(owner.action(room, payload));
  assert.equal(saved.rulesRevision, maxRulesRevision);
  assert.deepEqual(saved.gameOptions?.values, longest);
  assert.deepEqual((await fixture.pool.query('SELECT game_options FROM rooms WHERE id = $1', [room.id])).rows[0].game_options, longest);
});

test('serializes competing one-player saves and opening, and restores the selected options from saved state', { timeout: 25_000 }, async (t) => {
  let failSetup = true;
  let successfulSetups = 0;
  const [older, current] = optionModules();
  const fixture = await startRoomFixture(false, [older, { ...current, setup(context) {
    if (failSetup) throw new Error('setup failure');
    assert.ok(Object.isFrozen(context.options));
    successfulSetups++;
    return current.setup(context);
  } }]);
  t.after(() => fixture.close());
  await enable(fixture.origin);
  const owner = client(fixture.origin);
  await owner.guest();
  const room = await create(owner, 1);

  const alternatives: GameOptionValues[] = [edited, { ...edited, rounds: 12 }];
  const responses = await Promise.all(alternatives.map((options) => owner.action(room, change(room, options))));
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);
  const winner = responses.findIndex(({ ok }) => ok);
  const saved = await snapshot(Promise.resolve(responses[winner]));
  assert.deepEqual(saved.gameOptions?.values, alternatives[winner]);
  await expectError(Promise.resolve(responses[1 - winner]), 409, 'STALE_RULES');
  await expectError(owner.action(room, start(room)), 409, 'STALE_RULES');
  await expectError(owner.action(room, start(saved)), 500, 'INTERNAL_ERROR');
  assert.deepEqual(await snapshot(owner.room(room)), saved);
  assert.equal((await fixture.pool.query('SELECT id FROM matches')).rowCount, 0);

  failSetup = false;
  const started = await snapshot(owner.action(room, start(saved)));
  await expectError(owner.action(room, change(saved, currentDefaults)), 409, 'ROOM_LOCKED');
  assert.deepEqual(started.match?.view.details, { ...alternatives[winner], restores: 0 });
  assert.equal(successfulSetups, 1);
  const paused = await snapshot(owner.action(room, continuation(started, 'pause')));
  const [newDefault, oldDefault] = optionModules('1');
  await fixture.restart([newDefault, { ...oldDefault, setup() { throw new Error('match must restore its persisted state'); } }]);
  assert.deepEqual(await snapshot(owner.room(room)), { ...paused, game: { ...paused.game, default: false } });
  const newRoom = await create(owner, 1);
  assert.equal(newRoom.game.version, '1');
  assert.deepEqual(newRoom.gameOptions?.values, olderDefaults);
  await expectError(owner.action(newRoom, change(newRoom, edited)), 400, 'INVALID_GAME_OPTIONS');
  const response = await owner.action(room, continuation(paused, 'reopen'));
  assert.equal(response.status, 200);
  const { room: reopened } = await response.json() as { room: RoomView };
  const resumed = await snapshot(owner.action(room, continuation(reopened, 'resume')));
  assert.equal(resumed.game.version, '2');
  assert.equal(resumed.match?.id, started.match?.id);
  assert.equal(resumed.rulesRevision, saved.rulesRevision);
  assert.deepEqual(resumed.match?.view.details, { ...alternatives[winner], restores: 1 });
  assert.deepEqual(resumed.gameOptions, saved.gameOptions);
  assert.deepEqual(await snapshot(owner.room(room)), resumed);

  await fixture.restart([newDefault]);
  await expectError(owner.room(room), 409, 'GAME_VERSION_UNAVAILABLE');
});

test('upgrades pre-options waiting and started rooms with exact-version defaults and existing match state', { timeout: 25_000 }, async (t) => {
  const host = randomUUID();
  const waiting = randomUUID();
  const legacy = randomUUID();
  const active = randomUUID();
  const matchId = randomUUID();
  const originalState = { hints: false, style: 'relaxed', rounds: 4, restores: 3 };
  const token = newToken();
  const fixture = await startRoomFixture(false, optionModules(), async (pool) => {
    await pool.query('CREATE TABLE schema_migrations (name text PRIMARY KEY, installed_at timestamptz NOT NULL DEFAULT now())');
    for (const name of ['001_foundation.sql', '002_rooms.sql', '003_matches.sql', '004_match_resume.sql']) {
      await pool.query(await readFile(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
      await pool.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
    }
    await pool.query("INSERT INTO principals (id, kind, display_name) VALUES ($1, 'guest', '房主')", [host]);
    await pool.query("INSERT INTO sessions (token_digest, principal_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')", [digestToken(token), host]);
    await pool.query('INSERT INTO game_settings (game_id, enabled) VALUES ($1, true)', [optionGameId]);
    for (const [id, status] of [[waiting, 'waiting'], [legacy, 'started'], [active, 'started']]) {
      await pool.query(`INSERT INTO rooms (id, game_id, game_version, name, capacity, visibility, host_id, status)
        VALUES ($1, $2, '1', '升级房', 1, 'private', $3, $4)`, [id, optionGameId, host, status]);
      await pool.query('INSERT INTO room_members (room_id, principal_id, seat) VALUES ($1, $2, 1)', [id, host]);
    }
    await pool.query('INSERT INTO matches (id, room_id, host_id, state) VALUES ($1, $2, $3, $4)', [matchId, active, host, originalState]);
  });
  t.after(() => fixture.close());
  const request = (id: string, input?: object) => fetch(`${fixture.origin}/api/rooms/${id}${input ? '/actions' : ''}`, {
    method: input ? 'POST' : 'GET', body: input && JSON.stringify(input),
    headers: { cookie: `vanillagame=${token}`, ...(input && { 'content-type': 'application/json', origin: fixture.origin }) },
  });
  for (const id of [waiting, legacy, active]) {
    const migrated = await snapshot(request(id));
    assert.deepEqual(migrated.gameOptions?.values, olderDefaults);
    assert.equal(migrated.rulesRevision, 1);
  }
  const waitingRoom = await snapshot(request(waiting));
  await expectError(request(waiting, { action: 'start' }), 409, 'STALE_RULES');
  assert.deepEqual((await snapshot(request(waiting, start(waitingRoom)))).match?.view.details, { ...olderDefaults, restores: 0 });
  assert.deepEqual((await snapshot(request(legacy, { action: 'start' }))).match?.view.details, { ...olderDefaults, restores: 0 });
  const remaining = await snapshot(request(active, { action: 'start' }));
  assert.equal(remaining.match?.id, matchId);
  assert.deepEqual(remaining.match?.view.details, originalState);
  assert.deepEqual((await fixture.pool.query('SELECT game_options FROM rooms WHERE id = $1', [legacy])).rows[0].game_options, olderDefaults);
});
