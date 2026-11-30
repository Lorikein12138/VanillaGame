import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type { AdminAccount, AdminSession } from '../shared/platform.ts';
import type { Config } from './config.ts';
import { transaction } from './database.ts';
import { credentials, empty, HttpError, invalidCredentials, parse } from './schemas.ts';
import { checkPassword, digestToken, dummyPasswordHash, hashPassword, newToken } from './security.ts';
import { sessionCookie } from './session-cookie.ts';

const sessionSeconds = 30 * 24 * 60 * 60;

interface AdminRow extends AdminAccount {
  password_hash: string;
}

export async function bootstrapAdmin(pool: Pool, admin: Config['admin']) {
  if (!admin) return;
  await transaction(pool, async (client) => {
    await client.query('SELECT id FROM settings WHERE id = 1 FOR UPDATE');
    const existing = await client.query('SELECT 1 FROM admin_accounts LIMIT 1');
    if (existing.rowCount) return;
    await client.query('INSERT INTO admin_accounts (id, email, password_hash) VALUES ($1, $2, $3)',
      [randomUUID(), admin.email, await hashPassword(admin.password)]);
  });
}

export function createAdminAuth(pool: Pool, config: Config) {
  const { cookieName, cookie, sessionDigest } = sessionCookie('vanillagame-admin', config.secureCookie);

  async function identify(request: FastifyRequest) {
    const digest = sessionDigest(request);
    if (!digest) return null;
    const { rows: [admin] } = await pool.query<AdminAccount>(`SELECT a.id, a.email FROM admin_sessions s
      JOIN admin_accounts a ON a.id = s.admin_id WHERE s.token_digest = $1 AND s.expires_at > now()`, [digest]);
    return admin ?? null;
  }

  async function requireAdmin(request: FastifyRequest) {
    const admin = await identify(request);
    if (!admin) throw new HttpError(401, 'ADMIN_SESSION_REQUIRED', '请登录管理后台。');
    return admin;
  }

  function routes(app: FastifyInstance) {
    app.get('/api/admin/session', async (request): Promise<AdminSession> => ({ admin: await identify(request) }));

    app.post('/api/admin/auth/login', { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } }, async (request, reply): Promise<AdminSession> => {
      const input = parse(credentials, request.body);
      const { rows: [admin] } = await pool.query<AdminRow>('SELECT id, email, password_hash FROM admin_accounts WHERE email = $1', [input.email]);
      if (!await checkPassword(input.password, admin?.password_hash ?? dummyPasswordHash) || !admin) throw invalidCredentials();

      const token = newToken();
      const previous = sessionDigest(request);
      const account = await transaction(pool, async (client) => {
        const { rows: [current] } = await client.query<AdminRow>('SELECT id, email, password_hash FROM admin_accounts WHERE id = $1 FOR UPDATE', [admin.id]);
        if (current?.password_hash !== admin.password_hash) throw invalidCredentials();
        if (previous) await client.query('DELETE FROM admin_sessions WHERE token_digest = $1', [previous]);
        await client.query('DELETE FROM admin_sessions WHERE admin_id = $1 AND expires_at <= now()', [admin.id]);
        await client.query(`INSERT INTO admin_sessions (token_digest, admin_id, expires_at)
          VALUES ($1, $2, now() + $3::integer * interval '1 second')`, [digestToken(token), admin.id, sessionSeconds]);
        return { id: current.id, email: current.email };
      });
      reply.setCookie(cookieName, token, { ...cookie, maxAge: sessionSeconds });
      return { admin: account };
    });

    app.post('/api/admin/auth/logout', async (request, reply): Promise<AdminSession> => {
      parse(empty, request.body);
      const digest = sessionDigest(request);
      if (digest) await pool.query('DELETE FROM admin_sessions WHERE token_digest = $1', [digest]);
      reply.clearCookie(cookieName, cookie);
      return { admin: null };
    });
  }

  return { requireAdmin, routes };
}

export type AdminAuth = ReturnType<typeof createAdminAuth>;
