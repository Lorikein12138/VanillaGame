import type { FastifyRequest } from 'fastify';
import { token } from './schemas.ts';
import { digestToken } from './security.ts';

export function sessionCookie(name: string, secure: boolean) {
  const cookieName = secure ? `__Host-${name}` : name;
  const cookie = { path: '/', httpOnly: true, sameSite: 'lax' as const, secure };

  function sessionDigest(request: FastifyRequest) {
    const checked = token.safeParse(request.cookies[cookieName]);
    return checked.success ? digestToken(checked.data) : null;
  }

  return { cookieName, cookie, sessionDigest };
}
