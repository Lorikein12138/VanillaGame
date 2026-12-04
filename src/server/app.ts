import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import staticFiles from '@fastify/static';
import Fastify from 'fastify';
import type { Pool } from 'pg';
import { riskGame, riskGameSlug } from '../shared/risk-300.ts';
import { createAdminAuth } from './admin-auth.ts';
import { authRoutes, createAuth } from './auth.ts';
import type { Config } from './config.ts';
import { databaseReady } from './database.ts';
import type { GameModule } from './game-module.ts';
import { createGameCatalog, gameRoutes, registeredGames } from './games.ts';
import { profileRoutes } from './profile.ts';
import { roomRoutes } from './room-routes.ts';
import { HttpError, jsonBodyLimit } from './schemas.ts';
import { createMailer, settingsRoutes } from './settings.ts';
import type { MailDelivery } from './settings.ts';

interface AppOptions {
  config: Config;
  pool: Pool;
  logger?: boolean;
  deliverMail?: MailDelivery;
  gameModules?: readonly GameModule[];
  webRoot?: URL;
}

export async function createApp({
  config, pool, logger = false, deliverMail, gameModules = registeredGames,
  webRoot = new URL('../web/', import.meta.url),
}: AppOptions) {
  const catalog = await createGameCatalog(pool, gameModules);
  const app = Fastify({
    logger,
    logController: new Fastify.LogController({ disableRequestLogging: true }),
    trustProxy: config.trustedProxyHops ? (_address, hop) => hop < config.trustedProxyHops : false,
    bodyLimit: jsonBodyLimit,
  });
  await app.register(cookie);
  await app.register(rateLimit, { global: false });

  app.addHook('onRequest', async (request, reply) => {
    reply.headers({
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    });
    if (!request.routeOptions.url?.startsWith('/api/') && !request.url.startsWith('/api/')) return;
    reply.header('cache-control', 'no-store');
    if (!['POST', 'PATCH', 'PUT', 'DELETE'].includes(request.method)) return;
    if (request.headers.origin !== config.publicUrl.origin) {
      throw new HttpError(403, 'INVALID_ORIGIN', '请求来源与当前站点不一致。');
    }
    const contentType = request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/json') throw new HttpError(415, 'JSON_REQUIRED', '请求必须使用 JSON。');
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) return reply.code(error.status).send({ code: error.code, message: error.message });
    const fastifyError = error as { statusCode?: number; code?: string };
    if (fastifyError.statusCode === 429) return reply.code(429).send({ code: 'RATE_LIMITED', message: '请求过于频繁，请稍后再试。' });
    if (fastifyError.statusCode && fastifyError.statusCode < 500) {
      return reply.code(fastifyError.statusCode).send({ code: 'INVALID_REQUEST', message: '无法处理此请求。' });
    }
    app.log.error('Unexpected request error');
    return reply.code(500).send({ code: 'INTERNAL_ERROR', message: '服务暂时不可用，请稍后重试。' });
  });

  const index = config.production ? await readFile(new URL('index.html', webRoot), 'utf8') : undefined;
  app.setNotFoundHandler((request, reply) => {
    const pathname = request.url.split('?', 1)[0];
    if (index !== undefined && request.method === 'GET' && !/^\/(?:api|assets)(?:\/|$)/i.test(pathname)) {
      reply.header('vary', 'accept').header('cache-control', 'no-store');
      if (request.headers.accept?.split(',').some((type) => type.trim().split(';', 1)[0] === 'text/html')) {
        return reply.code(404).type('text/html; charset=utf-8').send(index);
      }
    }
    return reply.code(404).send({ code: 'NOT_FOUND', message: '未找到此页面或接口。' });
  });
  app.get('/api/health', async (_request, reply) => {
    const ready = await databaseReady(pool).catch(() => false);
    return reply.code(ready ? 200 : 503).send({ status: ready ? 'ok' : 'unavailable' });
  });
  const auth = createAuth(pool, config);
  const adminAuth = createAdminAuth(pool, config);
  const sendMail = createMailer(pool, config.encryptionKey, deliverMail);
  authRoutes(app, pool, config, auth, sendMail);
  profileRoutes(app, pool, auth);
  adminAuth.routes(app);
  settingsRoutes(app, pool, config, adminAuth, sendMail);
  gameRoutes(app, catalog, adminAuth);
  roomRoutes(app, pool, auth, catalog);

  if (index !== undefined) {
    await app.register(staticFiles, { root: fileURLToPath(new URL('assets/', webRoot)), prefix: '/assets/', immutable: true, maxAge: '1y' });
    app.get<{ Params: { gameId: string } }>('/:gameId/lobby/create', (request, reply) => {
      const { gameId } = request.params;
      if (gameId === 'api' || gameId === 'assets') return reply.callNotFound();
      return reply.redirect(`/${encodeURIComponent(gameId)}/lobby`);
    });
    const pages = ['/', '/:gameId/lobby', '/:gameId/lobby/invite', `/${riskGame.id}/lobby/create`, `/${riskGameSlug}/lobby/create`, '/:gameId/room/:number',
      '/:gameId/room/:number/:code', '/:gameId/game/:number', '/rooms/:id', '/invite', '/invite/resume', '/account',
      '/matches', '/matches/', '/my-matches', '/my-matches/', '/results',
      '/login', '/register', '/forgot', '/verify', '/reset', '/results/:playerId',
      '/console', '/console/', '/console/login', '/console/login/', '/console/games', '/console/games/', '/console/mail', '/console/mail/'];
    for (const path of pages) {
      app.get<{ Params: { gameId?: string; code?: string } }>(path, async (request, reply) => {
        if (request.params.gameId === 'api' || request.params.gameId === 'assets') return reply.callNotFound();
        return reply.header('cache-control', request.params.code === undefined ? 'no-cache' : 'no-store').type('text/html; charset=utf-8').send(index);
      });
    }
  }

  return app;
}
