import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import type { FastifyInstance, InjectOptions } from 'fastify';
import type { PlatformSettings, Session } from '../src/shared/platform.ts';
import { createApp } from '../src/server/app.ts';
import { bootstrapAdmin } from '../src/server/auth.ts';
import { readConfig } from '../src/server/config.ts';
import { connect, migrate } from '../src/server/database.ts';
import { digestToken } from '../src/server/security.ts';
import type { MailMessage } from '../src/server/settings.ts';

const publicUrl = 'https://games.example.com';
const adminEmail = 'admin@example.com';
const password = 'Unrelated-test-password-12';
const replacement = 'Replacement-password-fixture';

function browser(app: FastifyInstance, ip: number) {
  let cookie = '';
  return {
    get cookie() { return cookie; },
    async send(method: InjectOptions['method'], url: string, payload?: object) {
      const response = await app.inject({ method, url, payload, remoteAddress: `127.0.0.${ip}`, headers: {
        origin: publicUrl,
        ...(payload ? { 'content-type': 'application/json' } : {}),
        ...(cookie ? { cookie } : {}),
      } });
      const setCookie = response.headers['set-cookie'];
      if (typeof setCookie === 'string') cookie = setCookie.split(';', 1)[0];
      return response;
    },
  };
}

test('platform lifecycle against isolated PostgreSQL', { timeout: 30_000 }, async (t) => {
  const configuredDatabase = process.env.TEST_DATABASE_URL;
  assert.ok(configuredDatabase, 'Set TEST_DATABASE_URL to a PostgreSQL database dedicated to tests.');
  const connection = connect(configuredDatabase);
  const schema = `vg_test_${randomUUID().replaceAll('-', '')}`;
  const schemaUrl = new URL(configuredDatabase);
  schemaUrl.searchParams.set('options', `-c search_path=${schema}`);
  const pool = connect(schemaUrl.href);
  let app: FastifyInstance | undefined;
  try {
    await connection.query(`CREATE SCHEMA ${schema}`);
    await migrate(pool);
    await migrate(pool);
    const config = readConfig({
      DATABASE_URL: schemaUrl.href,
      PUBLIC_URL: publicUrl,
      SETTINGS_ENCRYPTION_KEY: '51'.repeat(32),
      ADMIN_EMAIL: adminEmail,
      ADMIN_PASSWORD: password,
    });
    await bootstrapAdmin(pool, config.admin);
    await bootstrapAdmin(pool, { email: 'another@example.com', password });
    assert.equal((await pool.query(`SELECT 1 FROM principals WHERE role = 'admin'`)).rowCount, 1);
    const outbox: MailMessage[] = [];
    const deliveredPasswords: (string | null)[] = [];
    const server = await createApp({ config, pool, async deliverMail(_smtp, smtpPassword, message) {
      outbox.push(message);
      deliveredPasswords.push(smtpPassword);
    } });
    app = server;
    const anonymous = browser(server, 2);
    const player = browser(server, 3);
    const admin = browser(server, 4);

    await t.test('health, empty directory, same-origin JSON and guest isolation', async () => {
      assert.equal((await anonymous.send('GET', '/api/health')).statusCode, 200);
      assert.deepEqual((await anonymous.send('GET', '/api/games')).json(), { games: [] });
      assert.equal((await anonymous.send('GET', '/api/unknown')).statusCode, 404);
      const blockOrigin = await server.inject({ method: 'POST', url: '/api/auth/guest', payload: {}, headers: { origin: 'https://other.example.com' } });
      assert.equal(blockOrigin.json().code, 'INVALID_ORIGIN');
      const noOrigin = await server.inject({ method: 'POST', url: '/api/auth/guest', payload: {} });
      assert.equal(noOrigin.statusCode, 403);
      const form = await server.inject({ method: 'POST', url: '/api/auth/guest', payload: 'test', headers: { origin: publicUrl, 'content-type': 'text/plain' } });
      assert.equal(form.json().code, 'JSON_REQUIRED');

      const visitor = await player.send('POST', '/api/auth/guest', {});
      const profile = visitor.json<Session>().player!;
      assert.equal(profile.kind, 'guest');
      assert.match(String(visitor.headers['set-cookie']), /^__Host-vanillagame=.*;.*HttpOnly.*Secure.*SameSite=Lax/);
      const tokenDigest = digestToken(player.cookie.split('=')[1]);
      assert.equal((await pool.query('SELECT 1 FROM sessions WHERE token_digest = $1', [tokenDigest])).rowCount, 1);
      assert.equal((await player.send('GET', '/api/session')).json<Session>().player?.id, profile.id);
      assert.deepEqual((await anonymous.send('GET', '/api/session')).json(), { player: null });
      assert.equal((await anonymous.send('GET', `/api/users/${profile.id}/results`)).statusCode, 404);
      assert.equal((await player.send('GET', `/api/users/${profile.id}/results`)).statusCode, 404);
      assert.equal((await player.send('PATCH', '/api/me', { resultsPublic: true })).statusCode, 403);
      assert.equal((await player.send('GET', '/api/admin/settings')).statusCode, 403);
      assert.equal((await anonymous.send('GET', '/api/admin/settings')).statusCode, 401);
    });

    await t.test('admin changes persist and SMTP credentials stay redacted', async () => {
      const unavailable = await anonymous.send('POST', '/api/auth/register', { email: 'disabled@example.com', password, displayName: '未配置' });
      assert.equal(unavailable.json().code, 'SMTP_UNAVAILABLE');
      const resetWithoutMail = await anonymous.send('POST', '/api/auth/request-password-reset', { email: 'disabled@example.com' });
      assert.equal(resetWithoutMail.json().code, 'SMTP_UNAVAILABLE');
      assert.equal((await pool.query('SELECT 1 FROM registrations')).rowCount, 0);
      assert.equal((await admin.send('POST', '/api/auth/login', { email: adminEmail, password })).statusCode, 200);
      const smtp = { enabled: true, host: 'mail.example.com', port: 587, tls: 'starttls', username: 'mailer', sender: 'games@example.com' };
      const changed = await admin.send('PATCH', '/api/admin/settings', {
        guestCanCreate: false, guestCanJoin: false, guestSessionHours: 4, accountSessionDays: 14,
        smtp: { ...smtp, password: 'private-smtp-password' },
      });
      assert.equal(changed.statusCode, 200);
      assert.equal(changed.json<PlatformSettings>().smtp.passwordConfigured, true);
      assert.doesNotMatch(changed.body, /private-smtp-password/);
      const stored = (await pool.query<{ smtp_secret: string }>('SELECT smtp_secret FROM settings')).rows[0].smtp_secret;
      assert.notEqual(stored, 'private-smtp-password');
      await admin.send('PATCH', '/api/admin/settings', { smtp: { ...smtp, password: '' } });
      assert.equal((await pool.query('SELECT smtp_secret FROM settings')).rows[0].smtp_secret, stored);
      const check = await admin.send('GET', '/api/admin/settings');
      assert.equal(check.json<PlatformSettings>().guestCanJoin, false);
      assert.doesNotMatch(check.body, /private-smtp-password/);
      const email = await admin.send('POST', '/api/admin/smtp/test', {});
      assert.equal(email.statusCode, 200);
      assert.equal(outbox.at(-1)?.to, adminEmail);
      assert.equal(deliveredPasswords.at(-1), 'private-smtp-password');
      const guest = await anonymous.send('POST', '/api/auth/guest', {});
      assert.match(String(guest.headers['set-cookie']), /Max-Age=14400/);
    });

    function tokenFromLatestMail() {
      const link = new URL(outbox.at(-1)!.text.split('\n').at(-1)!);
      assert.equal(link.origin, publicUrl);
      assert.equal(link.searchParams.has('token'), false);
      return new URLSearchParams(link.hash.slice(1)).get('token')!;
    }

    await t.test('verified upgrades preserve local identity while another browser receives an independent account', async () => {
      const original = (await player.send('GET', '/api/session')).json<Session>().player!;
      const oldCookie = player.cookie;
      const register = await player.send('POST', '/api/auth/register', { email: ' Test@Example.com ', password, displayName: '桌游玩家' });
      assert.equal(register.statusCode, 202);
      const verify = tokenFromLatestMail();
      assert.equal(outbox.at(-1)?.to, 'test@example.com');
      assert.equal((await pool.query('SELECT 1 FROM registrations WHERE token_digest = $1', [digestToken(verify)])).rowCount, 1);
      assert.equal((await player.send('POST', '/api/auth/verify-email', { token: verify, password: replacement })).statusCode, 401);
      const verified = await player.send('POST', '/api/auth/verify-email', { token: verify, password });
      assert.equal(verified.statusCode, 200);
      assert.equal(verified.json<Session>().player?.id, original.id);
      assert.match(String(verified.headers['set-cookie']), /Max-Age=1209600/);
      assert.deepEqual((await server.inject({ url: '/api/session', headers: { cookie: oldCookie } })).json(), { player: null });
      assert.equal((await player.send('POST', '/api/auth/verify-email', { token: verify, password })).json().code, 'INVALID_LINK');

      const other = browser(server, 5);
      const originalGuest = (await anonymous.send('GET', '/api/session')).json<Session>().player!;
      await anonymous.send('POST', '/api/auth/register', { email: 'other@example.com', password, displayName: '跨设备' });
      const another = await other.send('POST', '/api/auth/verify-email', { token: tokenFromLatestMail(), password });
      assert.equal(another.statusCode, 200);
      assert.notEqual(another.json<Session>().player?.id, originalGuest.id);
      assert.equal((await anonymous.send('GET', '/api/session')).json<Session>().player?.kind, 'guest');

      await other.send('POST', '/api/auth/logout', {});
      await other.send('POST', '/api/auth/register', { email: 'expired@example.com', password, displayName: '过期验证' });
      const expired = tokenFromLatestMail();
      await pool.query(`UPDATE registrations SET expires_at = now() WHERE token_digest = $1`, [digestToken(expired)]);
      assert.equal((await other.send('POST', '/api/auth/verify-email', { token: expired, password })).json().code, 'INVALID_LINK');
    });

    await t.test('public result changes apply promptly without exposing account email', async () => {
      const owner = (await player.send('GET', '/api/session')).json<Session>().player!;
      const match = randomUUID();
      await pool.query(`INSERT INTO match_results VALUES ($1, 'test-game', '验收对局', now())`, [match]);
      await pool.query(`INSERT INTO result_players VALUES ($1, $2, 'win')`, [match, owner.id]);
      const result = await anonymous.send('GET', `/api/users/${owner.id}/results`);
      assert.equal(result.statusCode, 200);
      assert.equal(result.json().results[0].outcome, 'win');
      assert.doesNotMatch(result.body, /test@example.com/);
      await player.send('PATCH', '/api/me', { displayName: '我的新昵称', resultsPublic: false });
      assert.equal((await anonymous.send('GET', `/api/users/${owner.id}/results`)).statusCode, 404);
      assert.equal((await admin.send('GET', `/api/users/${owner.id}/results`)).statusCode, 404);
      assert.equal((await player.send('GET', '/api/me/results')).json().displayName, '我的新昵称');
      assert.equal((await player.send('GET', '/api/me/results')).json().results[0].matchId, match);
    });

    await t.test('password reset remains uniform and revokes sessions and one-time tokens', async () => {
      const second = browser(server, 6);
      assert.equal((await second.send('POST', '/api/auth/login', { email: 'TEST@example.com', password })).statusCode, 200);
      const none = await anonymous.send('POST', '/api/auth/request-password-reset', { email: 'undefined@example.com' });
      const active = await anonymous.send('POST', '/api/auth/request-password-reset', { email: 'test@example.com' });
      assert.equal(none.statusCode, 202);
      assert.equal(none.body, active.body);
      for (let attempt = 0; attempt < 20 && !outbox.at(-1)?.subject.includes('重设'); attempt++) await setTimeout(30);
      const reset = tokenFromLatestMail();
      assert.equal((await player.send('POST', '/api/auth/reset-password', { token: reset, password: replacement })).statusCode, 200);
      assert.deepEqual((await player.send('GET', '/api/session')).json(), { player: null });
      assert.deepEqual((await second.send('GET', '/api/session')).json(), { player: null });
      assert.equal((await second.send('POST', '/api/auth/reset-password', { token: reset, password })).json().code, 'INVALID_LINK');
      assert.equal((await second.send('POST', '/api/auth/login', { email: 'test@example.com', password })).statusCode, 401);
      assert.equal((await second.send('POST', '/api/auth/login', { email: 'test@example.com', password: replacement })).statusCode, 200);
      assert.equal((await second.send('POST', '/api/auth/logout', {})).statusCode, 200);
      assert.deepEqual((await second.send('GET', '/api/session')).json(), { player: null });
    });
  } finally {
    await app?.close();
    await pool.end();
    await connection.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await connection.end();
  }
});
