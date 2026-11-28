import { z } from 'zod';
import { emailAddress, password } from './schemas.ts';
import { secretKey } from './security.ts';

function origin(value: string) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
    || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('PUBLIC_URL 必须是包含协议的站点源。');
  }
  return url;
}

function integer(value: string, min: number, max: number) {
  return z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(min).max(max)).parse(value);
}

export function readConfig(env: NodeJS.ProcessEnv) {
  if (!env.DATABASE_URL) throw new Error('请配置 DATABASE_URL。');
  const port = integer(env.PORT || '3000', 1, 65535);
  const production = env.NODE_ENV === 'production';
  const publicUrl = origin(env.PUBLIC_URL || (production ? `http://localhost:${port}` : 'http://127.0.0.1:5173'));

  if (publicUrl.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(publicUrl.hostname)) {
    throw new Error('公开站点的 PUBLIC_URL 需要使用 HTTPS。');
  }
  const encryptionKey = env.SETTINGS_ENCRYPTION_KEY ? secretKey(env.SETTINGS_ENCRYPTION_KEY) : null;
  const admin = env.ADMIN_EMAIL || env.ADMIN_PASSWORD
    ? { email: emailAddress.parse(env.ADMIN_EMAIL), password: password.parse(env.ADMIN_PASSWORD) }
    : null;

  return {
    databaseUrl: env.DATABASE_URL,
    host: env.HOST || '127.0.0.1',
    port,
    publicUrl,
    secureCookie: publicUrl.protocol === 'https:',
    production,
    encryptionKey,
    admin,
    trustedProxyHops: integer(env.TRUST_PROXY_HOPS || '0', 0, 10),
  };
}

export type Config = ReturnType<typeof readConfig>;
