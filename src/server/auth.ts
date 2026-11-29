import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import type { Player, Session } from '../shared/platform.ts';
import type { Config } from './config.ts';
import { transaction } from './database.ts';
import { displayName, emailAddress, empty, HttpError, parse, password, token } from './schemas.ts';
import { checkPassword, digestToken, hashPassword, newToken } from './security.ts';
import type { Mailer } from './settings.ts';

const hour = 60 * 60;
const day = 24 * hour;
const dummyPasswordHash = `s1:${Buffer.alloc(16).toString('base64url')}:${Buffer.alloc(64).toString('base64url')}`;

interface PrincipalRow {
  id: string;
  kind: Player['kind'];
  role: Player['role'];
  display_name: string;
  email: string | null;
  password_hash: string | null;
  results_public: boolean;
}

interface RegistrationRow {
  guest_id: string | null;
  email: string;
  display_name: string;
  password_hash: string;
}

function playerView(row: PrincipalRow): Player {
  return {
    id: row.id,
    kind: row.kind,
    role: row.role,
    displayName: row.display_name,
    email: row.email,
    resultsPublic: row.results_public,
  };
}

async function issueSession(client: PoolClient, player: Player) {
  const { rows: [settings] } = await client.query<{ guest_session_hours: number; account_session_days: number }>(
    'SELECT guest_session_hours, account_session_days FROM settings WHERE id = 1',
  );
  const maxAge = player.kind === 'guest' ? settings.guest_session_hours * hour : settings.account_session_days * day;
  const token = newToken();
  await client.query(`DELETE FROM sessions WHERE principal_id = $1 AND expires_at <= now()`, [player.id]);
  await client.query(`INSERT INTO sessions (token_digest, principal_id, expires_at)
    VALUES ($1, $2, now() + $3::integer * interval '1 second')`, [digestToken(token), player.id, maxAge]);
  return { token, maxAge, player };
}

export async function bootstrapAdmin(pool: Pool, admin: Config['admin']) {
  if (!admin) return;
  await transaction(pool, async (client) => {
    await client.query('SELECT id FROM settings WHERE id = 1 FOR UPDATE');
    const existing = await client.query('SELECT id FROM principals WHERE role = $1', ['admin']);
    if (existing.rowCount) return;
    const reserved = await client.query('SELECT id FROM principals WHERE email = $1', [admin.email]);
    if (reserved.rowCount) throw new Error('初始管理员邮箱已被占用，请使用其他邮箱。');
    await client.query(`INSERT INTO principals (id, kind, role, display_name, email, password_hash, verified_at, results_public)
      VALUES ($1, 'account', 'admin', '管理员', $2, $3, now(), false)`,
    [randomUUID(), admin.email, await hashPassword(admin.password)]);
  });
}

export function createAuth(pool: Pool, config: Config) {
  const cookieName = config.secureCookie ? '__Host-vanillagame' : 'vanillagame';
  const cookie = { path: '/', httpOnly: true, sameSite: 'lax' as const, secure: config.secureCookie };

  function sessionDigest(request: FastifyRequest) {
    const checked = token.safeParse(request.cookies[cookieName]);
    return checked.success ? digestToken(checked.data) : null;
  }

  async function identify(request: FastifyRequest) {
    const digest = sessionDigest(request);
    if (!digest) return null;
    const { rows: [row] } = await pool.query<PrincipalRow>(`SELECT p.* FROM sessions s
      JOIN principals p ON p.id = s.principal_id
      WHERE s.token_digest = $1 AND s.expires_at > now() AND p.bot_room_id IS NULL`, [digest]);
    return row ? playerView(row) : null;
  }

  async function requirePlayer(request: FastifyRequest) {
    const player = await identify(request);
    if (!player) throw new HttpError(401, 'SESSION_REQUIRED', '请先登录或开启游客会话。');
    return player;
  }

  async function requireAdmin(request: FastifyRequest) {
    const player = await requirePlayer(request);
    if (player.role !== 'admin') throw new HttpError(403, 'ADMIN_REQUIRED', '此功能需要管理员权限。');
    return player;
  }

  function respondWithSession(reply: FastifyReply, session: Awaited<ReturnType<typeof issueSession>>): Session {
    reply.setCookie(cookieName, session.token, { ...cookie, maxAge: session.maxAge });
    return { player: session.player };
  }

  async function clearSession(request: FastifyRequest, reply: FastifyReply) {
    const digest = sessionDigest(request);
    if (digest) await pool.query('DELETE FROM sessions WHERE token_digest = $1', [digest]);
    reply.clearCookie(cookieName, cookie);
  }

  return { identify, requirePlayer, requireAdmin, sessionDigest, respondWithSession, clearSession };
}

export type Auth = ReturnType<typeof createAuth>;

const credentials = z.strictObject({ email: emailAddress, password });
const verification = z.strictObject({ token, password });
const accountAlreadyExists = () => new HttpError(409, 'ACCOUNT_EXISTS', '此邮箱已有账号，请登录或找回密码。');
const inactiveLink = () => new HttpError(400, 'INVALID_LINK', '此链接已失效，请重新申请。');

function emailLink(config: Config, view: string, value: string) {
  const url = new URL('/', config.publicUrl);
  url.pathname = `/${view}`;
  url.hash = new URLSearchParams({ token: value }).toString();
  return url.href;
}

async function lockEmail(client: PoolClient, email: string) {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 903))', [email]);
}

export function authRoutes(app: FastifyInstance, pool: Pool, config: Config, auth: Auth, sendMail: Mailer) {
  const authRate = { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } };
  const mailRate = { config: { rateLimit: { max: 4, timeWindow: '1 minute' } } };

  app.get('/api/session', async (request): Promise<Session> => ({ player: await auth.identify(request) }));

  app.post('/api/auth/guest', authRate, async (request, reply) => {
    const input = parse(z.strictObject({ displayName: displayName.optional() }), request.body);
    const current = await auth.identify(request);
    if (current) return { player: current };
    const id = randomUUID();
    const session = await transaction(pool, async (client) => {
      const { rows: [row] } = await client.query<PrincipalRow>(`INSERT INTO principals (id, kind, display_name, results_public)
        VALUES ($1, 'guest', $2, false) RETURNING *`, [id, input.displayName ?? `游客 #${id.slice(0, 4).toUpperCase()}`]);
      return issueSession(client, playerView(row));
    });
    return auth.respondWithSession(reply, session);
  });

  app.post('/api/auth/register', mailRate, async (request, reply) => {
    const input = parse(credentials.extend({ displayName }), request.body);
    const current = await auth.identify(request);
    if (current?.kind === 'account') throw new HttpError(409, 'ALREADY_SIGNED_IN', '请先退出当前账号。');
    await sendMail.requireAvailable();
    const value = newToken();
    const digest = digestToken(value);
    const hashed = await hashPassword(input.password);
    await transaction(pool, async (client) => {
      await lockEmail(client, input.email);
      const existing = await client.query('SELECT 1 FROM principals WHERE email = $1', [input.email]);
      if (existing.rowCount) throw accountAlreadyExists();
      await client.query('DELETE FROM registrations WHERE email = $1 AND expires_at <= now()', [input.email]);
      const registrations = await client.query(`SELECT 1 FROM registrations WHERE email = $1
        AND expires_at > now() + interval '23 hours' LIMIT 4`, [input.email]);
      if (registrations.rowCount === 4) throw new HttpError(429, 'RATE_LIMITED', '此邮箱近期申请次数较多，请稍后重试。');
      await client.query(`INSERT INTO registrations (token_digest, guest_id, email, display_name, password_hash, expires_at)
        VALUES ($1, $2, $3, $4, $5, now() + interval '24 hours')`,
      [digest, current?.id ?? null, input.email, input.displayName, hashed]);
    });
    try {
      await sendMail.send({
        to: input.email,
        subject: '验证你的 VanillaGame 邮箱',
        text: `打开链接并输入注册时设置的密码，完成邮箱验证。链接 24 小时内有效。\n\n${emailLink(config, 'verify', value)}`,
      });
    } catch (error) {
      await pool.query('DELETE FROM registrations WHERE token_digest = $1', [digest]);
      throw error;
    }
    return reply.code(202).send({ ok: true });
  });

  app.post('/api/auth/verify-email', authRate, async (request, reply) => {
    const input = parse(verification, request.body);
    const digest = digestToken(input.token);
    const { rows: [pending] } = await pool.query<RegistrationRow>(`SELECT * FROM registrations
      WHERE token_digest = $1 AND expires_at > now()`, [digest]);
    if (!pending) throw inactiveLink();
    if (!await checkPassword(input.password, pending.password_hash)) {
      throw new HttpError(401, 'INVALID_CREDENTIALS', '请输入注册时设置的密码。');
    }

    const session = await transaction(pool, async (client) => {
      await lockEmail(client, pending.email);
      const removed = await client.query('DELETE FROM registrations WHERE token_digest = $1 AND expires_at > now()', [digest]);
      if (!removed.rowCount) throw inactiveLink();
      const existing = await client.query('SELECT 1 FROM principals WHERE email = $1', [pending.email]);
      if (existing.rowCount) throw accountAlreadyExists();

      const guestSession = auth.sessionDigest(request);
      const upgraded = pending.guest_id && guestSession ? (await client.query<PrincipalRow>(`UPDATE principals
        SET kind = 'account', email = $2, password_hash = $3, display_name = $4, verified_at = now(), results_public = true
        WHERE id = $1 AND kind = 'guest' AND EXISTS (
          SELECT 1 FROM sessions WHERE token_digest = $5 AND principal_id = $1 AND expires_at > now()
        ) RETURNING *`,
      [pending.guest_id, pending.email, pending.password_hash, pending.display_name, guestSession])).rows[0] : undefined;
      if (upgraded) {
        await client.query('DELETE FROM sessions WHERE principal_id = $1', [upgraded.id]);
        return issueSession(client, playerView(upgraded));
      }
      const { rows: [created] } = await client.query<PrincipalRow>(`INSERT INTO principals
        (id, kind, email, password_hash, display_name, verified_at)
        VALUES ($1, 'account', $2, $3, $4, now()) RETURNING *`,
      [randomUUID(), pending.email, pending.password_hash, pending.display_name]);
      return issueSession(client, playerView(created));
    });
    return auth.respondWithSession(reply, session);
  });

  app.post('/api/auth/login', authRate, async (request, reply) => {
    const input = parse(credentials, request.body);
    const { rows: [row] } = await pool.query<PrincipalRow>('SELECT * FROM principals WHERE email = $1', [input.email]);
    const valid = await checkPassword(input.password, row?.password_hash || dummyPasswordHash);
    const badLogin = () => new HttpError(401, 'INVALID_CREDENTIALS', '邮箱或密码不正确。');
    if (!valid || !row) throw badLogin();

    const session = await transaction(pool, async (client) => {
      const { rows: [current] } = await client.query<PrincipalRow>('SELECT * FROM principals WHERE id = $1 FOR UPDATE', [row.id]);
      if (current?.password_hash !== row.password_hash) throw badLogin();
      const oldDigest = auth.sessionDigest(request);
      if (oldDigest) await client.query('DELETE FROM sessions WHERE token_digest = $1', [oldDigest]);
      return issueSession(client, playerView(current));
    });
    return auth.respondWithSession(reply, session);
  });

  app.post('/api/auth/logout', async (request, reply) => {
    parse(empty, request.body);
    await auth.clearSession(request, reply);
    return { player: null };
  });

  app.post('/api/auth/request-password-reset', mailRate, async (request, reply) => {
    const input = parse(z.strictObject({ email: emailAddress }), request.body);
    await sendMail.requireAvailable();
    const value = newToken();
    const shouldSend = await transaction(pool, async (client) => {
      const { rows: [row] } = await client.query<{ id: string }>('SELECT id FROM principals WHERE email = $1 FOR UPDATE', [input.email]);
      if (!row) return false;
      await client.query('DELETE FROM email_tokens WHERE principal_id = $1 AND expires_at <= now()', [row.id]);
      const recent = await client.query(`SELECT 1 FROM email_tokens
        WHERE principal_id = $1 AND expires_at > now() + interval '25 minutes'`, [row.id]);
      if (recent.rowCount) return false;
      await client.query(`INSERT INTO email_tokens (token_digest, principal_id, expires_at)
        VALUES ($1, $2, now() + interval '30 minutes')`, [digestToken(value), row.id]);
      return true;
    });
    if (shouldSend) {
      void sendMail.send({
        to: input.email,
        subject: '重设你的 VanillaGame 密码',
        text: `打开链接重设密码。链接 30 分钟内有效。\n\n${emailLink(config, 'reset', value)}`,
      }).catch(async () => {
        app.log.warn('Password reset email delivery failed');
        await pool.query('DELETE FROM email_tokens WHERE token_digest = $1', [digestToken(value)]).catch(() => {});
      });
    }
    return reply.code(202).send({ ok: true });
  });

  app.post('/api/auth/reset-password', authRate, async (request, reply) => {
    const input = parse(verification, request.body);
    const digest = digestToken(input.token);
    const { rows: [candidate] } = await pool.query<{ principal_id: string }>(`SELECT principal_id FROM email_tokens
      WHERE token_digest = $1 AND expires_at > now()`, [digest]);
    if (!candidate) throw inactiveLink();
    const hashed = await hashPassword(input.password);
    await transaction(pool, async (client) => {
      await client.query('SELECT id FROM principals WHERE id = $1 FOR UPDATE', [candidate.principal_id]);
      const redeemed = await client.query('DELETE FROM email_tokens WHERE token_digest = $1 AND expires_at > now()', [digest]);
      if (!redeemed.rowCount) throw inactiveLink();
      await client.query('UPDATE principals SET password_hash = $2 WHERE id = $1', [candidate.principal_id, hashed]);
      await client.query('DELETE FROM email_tokens WHERE principal_id = $1', [candidate.principal_id]);
      await client.query('DELETE FROM sessions WHERE principal_id = $1', [candidate.principal_id]);
    });
    const current = await auth.identify(request);
    if (!current) await auth.clearSession(request, reply);
    return { player: current };
  });
}
