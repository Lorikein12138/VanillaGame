import { Readable } from 'node:stream';
import { setTimeout } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { JsonValue } from '../shared/platform.ts';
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

function jsonbText(value: string) {
  return value.isWellFormed() && !value.includes('\0');
}

const maxMoveDepth = 128;

function jsonbValue(input: unknown): input is JsonValue {
  const pending = [{ value: input, depth: 0 }];
  while (pending.length) {
    const { value, depth } = pending.pop()!;
    if (depth > maxMoveDepth) return false;
    if (typeof value === 'string') {
      if (!jsonbText(value)) return false;
    } else if (value !== null && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        if (!jsonbText(key)) return false;
        pending.push({ value: child, depth: depth + 1 });
      }
    } else if (value !== null && typeof value !== 'boolean' && !Number.isFinite(value)) return false;
  }
  return true;
}

const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('settings'), ...settings }),
  z.strictObject({ action: z.enum(['transfer', 'remove']), playerId: roomId }),
  z.strictObject({ action: z.literal('ready'), ready: z.boolean() }),
  z.strictObject({ action: z.enum(['leave', 'start', 'invite']) }),
  z.strictObject({
    action: z.literal('move'),
    expectedRevision: z.number().int().min(1).max(2_147_483_647),
    commandId: z.uuid(),
    move: z.custom<JsonValue>(jsonbValue),
  }),
]);

export function roomRoutes(app: FastifyInstance, pool: Pool, auth: Auth, catalog: GameCatalog) {
  const rooms = createRoomService(pool, catalog);
  const streams = new Set<AbortController>();
  const listeners = new Map<string, Set<() => void>>();

  function publish(id: string) {
    for (const wake of listeners.get(id.toLowerCase()) ?? []) wake();
  }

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
    const room = await rooms.join(actor, parse(roomId, request.params.id));
    publish(room.id);
    return room;
  });

  app.post('/api/rooms/join-invite', { config: { rateLimit: { max: 12, timeWindow: '1 minute' } } }, async (request) => {
    const actor = await auth.requirePlayer(request);
    const input = z.strictObject({ code: token }).safeParse(request.body);
    if (!input.success) throw new HttpError(404, 'INVALID_INVITE', '此邀请无效或已失效。');
    const room = await rooms.joinInvite(actor, input.data.code);
    publish(room.id);
    return room;
  });

  app.post('/api/match', async (request) => {
    const actor = await auth.requirePlayer(request);
    const input = parse(z.strictObject({ gameId }), request.body);
    const room = await rooms.match(actor, input.gameId);
    publish(room.id);
    return room;
  });

  app.get<{ Params: { id: string } }>('/api/rooms/:id', async (request) => {
    const actor = await auth.requirePlayer(request);
    return rooms.read(parse(roomId, request.params.id), actor.id);
  });

  app.post<{ Params: { id: string } }>('/api/rooms/:id/actions', async (request) => {
    const actor = await auth.requirePlayer(request);
    const id = parse(roomId, request.params.id);
    const result = await rooms.command(actor, id, parse(command, request.body));
    publish(id);
    return result;
  });

  app.get<{ Params: { id: string }; Querystring: { generation?: string } }>('/api/rooms/:id/events', async (request, reply) => {
    const id = parse(roomId, request.params.id).toLowerCase();
    const generation = parse(z.coerce.number().int().min(0).max(2_147_483_647).optional(), request.query.generation);
    const stream = new AbortController();
    let changed = new AbortController();
    const notify = () => changed.abort();
    const roomListeners = listeners.get(id) ?? new Set();
    roomListeners.add(notify);
    listeners.set(id, roomListeners);
    streams.add(stream);

    function detach() {
      streams.delete(stream);
      if (roomListeners.delete(notify) && !roomListeners.size) listeners.delete(id);
    }

    reply.raw.once('close', () => {
      stream.abort();
      detach();
    });

    async function* events() {
      let last = '';
      let observedGeneration = generation;
      try {
        while (!stream.signal.aborted) {
          // Register each wait before the personalized read so a concurrent commit cannot be missed.
          changed = new AbortController();
          const actor = await auth.requirePlayer(request);
          const room = await rooms.read(id, actor.id, observedGeneration);
          observedGeneration = room.generation;
          const snapshot = JSON.stringify(room);
          yield snapshot === last ? ': keepalive\n\n' : `event: room\ndata: ${snapshot}\n\n`;
          last = snapshot;
          const signal = AbortSignal.any([stream.signal, changed.signal]);
          await setTimeout(1000, undefined, { signal }).catch((error: unknown) => {
            if (!signal.aborted) throw error;
          });
        }
      } catch (error) {
        if (stream.signal.aborted) return;
        if (error instanceof HttpError) {
          yield `event: terminal\ndata: ${JSON.stringify({ code: error.code, message: error.message })}\n\n`;
          return;
        }
        throw error;
      } finally {
        detach();
      }
    }

    return reply.type('text/event-stream').header('x-accel-buffering', 'no').send(Readable.from(events()));
  });
}
