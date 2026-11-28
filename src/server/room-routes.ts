import { Readable } from 'node:stream';
import { setTimeout } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { Auth } from './auth.ts';
import type { GameCatalog } from './games.ts';
import { createRoomService } from './rooms.ts';
import { displayName, empty, HttpError, parse, token } from './schemas.ts';

const roomId = z.uuid();
const gameId = z.string().max(120).regex(/^[a-z0-9][a-z0-9-]*$/);
const settings = {
  name: displayName,
  visibility: z.enum(['public', 'private']),
  capacity: z.number().int().positive(),
};
const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('settings'), ...settings }),
  z.strictObject({ action: z.enum(['transfer', 'remove']), playerId: roomId }),
  z.strictObject({ action: z.literal('ready'), ready: z.boolean() }),
  z.strictObject({ action: z.enum(['leave', 'start', 'invite']) }),
]);

export function roomRoutes(app: FastifyInstance, pool: Pool, auth: Auth, catalog: GameCatalog) {
  const rooms = createRoomService(pool, catalog);
  const streams = new Set<AbortController>();
  app.addHook('preClose', async () => {
    for (const stream of streams) stream.abort();
  });

  app.get('/api/rooms', async () => ({ rooms: await rooms.list() }));

  app.post('/api/rooms', async (request, reply) => {
    const actor = await auth.requirePlayer(request);
    const input = parse(z.strictObject({ gameId, ...settings }), request.body);
    return reply.code(201).send(await rooms.create(actor, input));
  });

  app.post<{ Params: { id: string } }>('/api/rooms/:id/join', async (request) => {
    const actor = await auth.requirePlayer(request);
    parse(empty, request.body);
    return rooms.join(actor, parse(roomId, request.params.id));
  });

  app.post('/api/rooms/join-invite', { config: { rateLimit: { max: 12, timeWindow: '1 minute' } } }, async (request) => {
    const actor = await auth.requirePlayer(request);
    const input = z.strictObject({ code: token }).safeParse(request.body);
    if (!input.success) throw new HttpError(404, 'INVALID_INVITE', '此邀请无效或已失效。');
    return rooms.joinInvite(actor, input.data.code);
  });

  app.post('/api/match', async (request) => {
    const actor = await auth.requirePlayer(request);
    const input = parse(z.strictObject({ gameId }), request.body);
    return rooms.match(actor, input.gameId);
  });

  app.get<{ Params: { id: string } }>('/api/rooms/:id', async (request) => {
    const actor = await auth.requirePlayer(request);
    return rooms.read(parse(roomId, request.params.id), actor.id);
  });

  app.post<{ Params: { id: string } }>('/api/rooms/:id/actions', async (request) => {
    const actor = await auth.requirePlayer(request);
    return rooms.command(actor, parse(roomId, request.params.id), parse(command, request.body));
  });

  app.get<{ Params: { id: string }; Querystring: { generation?: string } }>('/api/rooms/:id/events', async (request, reply) => {
    const id = parse(roomId, request.params.id);
    const generation = parse(z.coerce.number().int().min(0).max(2_147_483_647).optional(), request.query.generation);
    const stream = new AbortController();
    streams.add(stream);
    reply.raw.once('close', () => {
      stream.abort();
      streams.delete(stream);
    });

    async function* events() {
      let last = '';
      let observedGeneration = generation;
      try {
        while (!stream.signal.aborted) {
          const actor = await auth.requirePlayer(request);
          const room = await rooms.read(id, actor.id, observedGeneration);
          observedGeneration = room.generation;
          const snapshot = JSON.stringify(room);
          yield snapshot === last ? ': keepalive\n\n' : `event: room\ndata: ${snapshot}\n\n`;
          last = snapshot;
          await setTimeout(1000, undefined, { signal: stream.signal });
        }
      } catch (error) {
        if (stream.signal.aborted) return;
        if (error instanceof HttpError) {
          yield `event: terminal\ndata: ${JSON.stringify({ code: error.code, message: error.message })}\n\n`;
          return;
        }
        throw error;
      } finally {
        streams.delete(stream);
      }
    }

    return reply.type('text/event-stream').header('x-accel-buffering', 'no').send(Readable.from(events()));
  });
}
