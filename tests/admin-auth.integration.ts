import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { bootstrapAdmin } from '../src/server/admin-auth.ts';
import { migrate } from '../src/server/database.ts';
import { digestToken, hashPassword, newToken } from '../src/server/security.ts';
import type { AdminSession, Session } from '../src/shared/platform.ts';
import { client, expectError } from './fixtures/room-client.ts';
import { fixtureAdmin, fixtureGame, fixturePlayer, roomFixtureModules, startRoomFixture } from './fixtures/rooms.ts';

test('admin migration preserves credentials, revokes old admin sessions and keeps historical links', { timeout: 20_000 }, async (t) => {
  const adminId = randomUUID();
  const playerId = randomUUID();
  const roomId = randomUUID();
  const resultId = randomUUID();
  const adminToken = newToken();
  const adminReset = newToken();
  const playerToken = newToken();
  const playerReset = newToken();
  const oldAdmin = { email: 'legacy-admin@example.com', password: 'Legacy-admin-password-fixture' };
  const oldHash = await hashPassword(oldAdmin.password);
  const fixture = await startRoomFixture(false, roomFixtureModules, async (pool) => {
    const directory = new URL('../migrations/', import.meta.url);
    const migrations = (await readdir(directory)).filter((name) => /^0(?:0\d|10)_.+\.sql$/.test(name)).sort();
    await pool.query('CREATE TABLE schema_migrations (name text PRIMARY KEY, installed_at timestamptz NOT NULL DEFAULT now())');
    for (const migration of migrations) {
      await pool.query(await readFile(new URL(migration, directory), 'utf8'));
      await pool.query('INSERT INTO schema_migrations (name) VALUES ($1)', [migration]);
    }
    await pool.query(`INSERT INTO principals (id, kind, role, display_name, email, password_hash, verified_at, results_public)
      VALUES ($1, 'account', 'admin', '旧后台身份', $2, $3, now(), false),
        ($4, 'account', 'player', '原有玩家', $5, $6, now(), true)`,
    [adminId, oldAdmin.email, oldHash, playerId, fixturePlayer.email, await hashPassword(fixturePlayer.password)]);
    await pool.query(`INSERT INTO sessions (token_digest, principal_id, expires_at) VALUES
      ($1, $2, now() + interval '1 day'), ($3, $4, now() + interval '1 day')`,
    [digestToken(adminToken), adminId, digestToken(playerToken), playerId]);
    await pool.query(`INSERT INTO email_tokens (token_digest, principal_id, expires_at) VALUES
      ($1, $2, now() + interval '10 minutes'), ($3, $4, now() + interval '10 minutes')`,
    [digestToken(adminReset), adminId, digestToken(playerReset), playerId]);
    await pool.query('INSERT INTO game_settings (game_id, enabled) VALUES ($1, true)', [fixtureGame.id]);
    await pool.query(`INSERT INTO rooms (id, game_id, game_version, name, visibility, capacity, host_id)
      VALUES ($1, $2, $3, '保留座位', 'private', 2, $4)`, [roomId, fixtureGame.id, fixtureGame.version, adminId]);
    await pool.query('INSERT INTO room_members (room_id, principal_id, seat) VALUES ($1, $2, 1), ($1, $3, 2)', [roomId, adminId, playerId]);
    await pool.query(`INSERT INTO match_results VALUES ($1, $2, $3, now())`, [resultId, fixtureGame.id, fixtureGame.name]);
    await pool.query(`INSERT INTO result_players VALUES ($1, $2, 'win')`, [resultId, adminId]);
  });
  t.after(fixture.close);
  const { pool, origin } = fixture;
  await migrate(pool);
  await bootstrapAdmin(pool, { ...oldAdmin, password: fixtureAdmin.password });
  assert.deepEqual((await pool.query(`SELECT id, email, password_hash = $1 AS same_hash FROM admin_accounts`, [oldHash])).rows,
    [{ id: adminId, email: oldAdmin.email, same_hash: true }]);
  assert.deepEqual((await pool.query(`SELECT kind, display_name, email, password_hash IS NULL AS no_password, verified_at, results_public
    FROM principals WHERE id = $1`, [adminId])).rows,
  [{ kind: 'guest', display_name: '旧后台身份', email: null, no_password: true, verified_at: null, results_public: false }]);
  assert.deepEqual((await pool.query('SELECT principal_id FROM sessions')).rows, [{ principal_id: playerId }]);
  assert.deepEqual((await pool.query('SELECT principal_id FROM email_tokens')).rows, [{ principal_id: playerId }]);
  assert.equal((await pool.query('SELECT 1 FROM room_members WHERE room_id = $1 AND principal_id = $2', [roomId, adminId])).rowCount, 1);
  assert.equal((await pool.query('SELECT 1 FROM result_players WHERE match_id = $1 AND principal_id = $2', [resultId, adminId])).rowCount, 1);

  const rawSession = (token: string, name = 'vanillagame') => fetch(`${origin}/api/session`, { headers: { cookie: `${name}=${token}` } });
  assert.deepEqual(await (await rawSession(adminToken)).json(), { player: null });
  assert.equal((await (await rawSession(playerToken)).json() as Session).player?.id, playerId);
  const reused = await fetch(`${origin}/api/admin/settings`, { headers: { cookie: `vanillagame-admin=${adminToken}` } });
  assert.equal(reused.status, 401);
  const admin = client(origin);
  const player = client(origin);
  await expectError(admin.request('/auth/reset-password', 'POST', { token: adminReset, password: fixtureAdmin.password }), 400, 'INVALID_LINK');
  await expectError(admin.request('/auth/login', 'POST', oldAdmin), 401, 'INVALID_CREDENTIALS');
  const login = await admin.request('/admin/auth/login', 'POST', oldAdmin);
  assert.equal(login.status, 200);
  assert.match(login.headers.get('set-cookie') ?? '', /^vanillagame-admin=/);
  assert.deepEqual((await login.json() as AdminSession).admin, { id: adminId, email: oldAdmin.email });
  assert.equal((await admin.request('/admin/settings')).status, 200);
  await expectError(admin.request(`/rooms/${roomId}`), 401, 'SESSION_REQUIRED');
  assert.equal((await player.request('/auth/login', 'POST', fixturePlayer)).status, 200);
  assert.equal((await player.request(`/rooms/${roomId}`)).status, 200);
  await expectError(player.request('/admin/settings'), 401, 'ADMIN_SESSION_REQUIRED');
});

test('fresh admin bootstrap accepts an email already used by a player', { timeout: 15_000 }, async (t) => {
  const id = randomUUID();
  const fixture = await startRoomFixture(false, roomFixtureModules, async (pool) => {
    await migrate(pool);
    await pool.query(`INSERT INTO principals (id, kind, display_name, email, password_hash, verified_at)
      VALUES ($1, 'account', '同邮箱玩家', $2, $3, now())`, [id, fixtureAdmin.email, await hashPassword(fixturePlayer.password)]);
  });
  t.after(fixture.close);
  const admin = client(fixture.origin);
  const player = client(fixture.origin);
  const login = await admin.request('/admin/auth/login', 'POST', fixtureAdmin);
  const ordinary = await player.request('/auth/login', 'POST', { email: fixtureAdmin.email, password: fixturePlayer.password });
  assert.equal(login.status, 200);
  assert.equal(ordinary.status, 200);
  assert.notEqual((await login.json() as AdminSession).admin?.id, id);
  assert.equal((await ordinary.json() as Session).player?.id, id);
});
