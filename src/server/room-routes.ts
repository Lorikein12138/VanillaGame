import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { validRoomName } from '../shared/platform.ts';
import type { JsonValue } from '../shared/platform.ts';
import type { Auth } from './auth.ts';
import type { GameCatalog } from './games.ts';
import { createRoomService } from './rooms.ts';
import { acquirePresence, clearPresence, releasePresence, waitingDecisions } from './room-automation.ts';
import { empty, HttpError, maxRulesRevision, parse, token } from './schemas.ts';

const roomId = z.uuid();
const gameId = z.string().max(120).regex(/^[a-z0-9][a-z0-9-]*$/);
const roomNumber = z.string().regex(/^[A-Z0-9]{16}$/);
const roomAddress = { gameId, number: roomNumber };
const roomInvite = z.union([z.strictObject({ code: token }),
  z.strictObject({ ...roomAddress, code: z.string().regex(/^[A-Z0-9]{6}$/) })]);
const settings = {
  name: z.string().trim().refine(validRoomName),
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

const versionedCommand = {
  expectedRevision: z.number().int().min(1).max(2_147_483_647),
  commandId: z.uuid(),
};
const streamRevision = z.coerce.number().int().min(0).max(2_147_483_647).optional();
const presenceGeneration = z.number().int().min(0).max(2_147_483_647);
const matchBinding = z.strictObject({ matchId: roomId, presenceGeneration: z.coerce.number().pipe(presenceGeneration) });
const optionalBinding = z.union([matchBinding, z.strictObject({})]).transform(({ matchId, presenceGeneration }) =>
  typeof matchId === 'string' ? { matchId, presenceGeneration } : undefined);
const expectedRulesRevision = z.number().int().min(1).max(maxRulesRevision);

const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('settings'), ...settings }),
  z.strictObject({ action: z.literal('game-options'), expectedRulesRevision, options: z.unknown() }),
  z.strictObject({ action: z.enum(['transfer', 'remove']), playerId: roomId }),
  z.strictObject({ action: z.literal('ready'), ready: z.boolean(), expectedRulesRevision: expectedRulesRevision.optional() }),
  z.strictObject({ action: z.literal('start'), expectedRulesRevision: expectedRulesRevision.optional(), waitingMatchId: roomId.optional() }),
  z.strictObject({ action: z.literal('leave'), waitingMatchId: roomId.optional() }),
  z.strictObject({ action: z.literal('invite') }),
  z.strictObject({ action: z.literal('add-bot'), seat: z.number().int().positive().optional() }),
  z.strictObject({
    action: z.literal('move'),
    ...versionedCommand,
    matchId: roomId.optional(),
    presenceGeneration: presenceGeneration.optional(),
    move: z.custom<JsonValue>(jsonbValue),
  }),
]);

export function roomRoutes(app: FastifyInstance, pool: Pool, auth: Auth, catalog: GameCatalog) {
  const rooms = createRoomService(pool, catalog);
  const streams = new Set<AbortController>();
  const listeners = new Map<string, Set<() => void>>();
  let cleanup: Promise<void> | undefined;
  let cleanupTimer: NodeJS.Timeout | undefined;
  let automation: Promise<void> | undefined;
  let automationTimer: NodeJS.Timeout | undefined;

  function publish(id: string) {
    for (const wake of listeners.get(id.toLowerCase()) ?? []) wake();
  }

  function cleanUp() {
    cleanup ??= clearPresence(pool).catch(() => {
      app.log.error('Could not clear expired room presence');
    }).then(() => rooms.closeExpiredWaitingRooms()).then((closed) => {
      closed.forEach(publish);
    }).catch(() => {
      app.log.error('Could not close expired waiting rooms');
    }).finally(() => { cleanup = undefined; });
    return cleanup;
  }

  function runAutomation() {
    automation ??= waitingDecisions(pool).then(async (candidates) => {
      for (const candidate of candidates) {
        try {
          if (await rooms.progress(candidate)) publish(candidate.room_id);
        } catch (error) {
          const code = error instanceof HttpError ? error.code : 'INTERNAL_ERROR';
          app.log.error({ roomId: candidate.room_id, code }, 'Could not advance automated decision');
        }
      }
    }).catch(() => {
      app.log.error('Could not list automated decisions');
    }).finally(() => { automation = undefined; });
  }

  app.addHook('onReady', async () => {
    await cleanUp();
    cleanupTimer = globalThis.setInterval(() => void cleanUp(), 30_000).unref();
    automationTimer = globalThis.setInterval(runAutomation, 350).unref();
  });

  app.addHook('preClose', async () => {
    globalThis.clearInterval(cleanupTimer);
    globalThis.clearInterval(automationTimer);
    for (const stream of streams) stream.abort();
    await Promise.all([cleanup, automation]);
  });

  app.get('/api/rooms', async () => ({ rooms: await rooms.list() }));

  app.get('/api/room-directory/:gameId/:number', async (request) => {
    const address = z.object(roomAddress).safeParse(request.params);
    if (!address.success) throw new HttpError(404, 'ROOM_NOT_FOUND', '没有可访问的房间。');
    const actor = await auth.identify(request);
    return rooms.locate(address.data.gameId, address.data.number, actor?.id ?? null);
  });

  app.get('/api/me/rooms', async (request) => {
    const actor = await auth.requirePlayer(request);
    const { cursor } = parse(z.strictObject({ cursor: roomId.optional() }), request.query);
    return rooms.myRooms(actor.id, cursor ?? null);
  });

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
    const input = roomInvite.safeParse(request.body);
    if (!input.success) throw new HttpError(404, 'INVALID_INVITE', '此邀请无效或已失效。');
    const room = await rooms.joinInvite(actor, input.data);
    publish(room.id);
    return room;
  });

  app.post<{ Params: { id: string } }>('/api/rooms/:id/exit-game', async (request) => {
    const actor = await auth.requirePlayer(request);
    const id = parse(roomId, request.params.id);
    const binding = parse(z.strictObject({ matchId: roomId, presenceGeneration: presenceGeneration.optional() }), request.body);
    const result = await rooms.exitGame(actor, id, binding.matchId, binding.presenceGeneration);
    publish(id);
    return result;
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
    return rooms.read(parse(roomId, request.params.id), actor.id, { binding: parse(optionalBinding, request.query) });
  });

  app.post<{ Params: { id: string } }>('/api/rooms/:id/actions', async (request) => {
    const actor = await auth.requirePlayer(request);
    const id = parse(roomId, request.params.id);
    const result = await rooms.command(actor, id, parse(command, request.body));
    publish(id);
    return result;
  });

  app.get<{ Params: { id: string }; Querystring: { generation?: string; matchId?: string; presenceGeneration?: string } }>('/api/rooms/:id/events', async (request, reply) => {
    const id = parse(roomId, request.params.id).toLowerCase();
    const { generation: inputGeneration, ...bindingQuery } = request.query;
    const generation = parse(streamRevision, inputGeneration);
    const binding = parse(optionalBinding, bindingQuery);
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
      let presenceGeneration: number | undefined;
      const connectionId = randomUUID();
      let lastPresence = 0;
      try {
        while (!stream.signal.aborted) {
          // Register each wait before the personalized read so a concurrent commit cannot be missed.
          changed = new AbortController();
          const actor = await auth.requirePlayer(request);
          let room = await rooms.read(id, actor.id, { priorGeneration: observedGeneration, binding, streaming: true });
          observedGeneration = room.generation;
          presenceGeneration ??= room.viewerPresenceGeneration;
          if ((room.status === 'waiting' || room.waitingMatchId || room.match?.status === 'active' || room.supportsBots)
            && room.match?.status !== 'cancelled' && !(room.match?.status === 'finished' && room.match.returnToLobby)
            && presenceGeneration === room.viewerPresenceGeneration && Date.now() - lastPresence >= 2400) {
            lastPresence = Date.now();
            await acquirePresence(pool, id, actor.id, connectionId, presenceGeneration, binding?.matchId);
            if (room.supportsBots || room.match?.status === 'active') {
              room = await rooms.read(id, actor.id, { priorGeneration: observedGeneration, binding, streaming: true });
            }
          }
          const match = room.match;
          const decision = match?.status === 'active' ? match.decision : undefined;
          // A changing clock sample is useful in new snapshots, but does not change the room state.
          const comparable = JSON.stringify(decision ? {
            ...room, match: { ...match, decision: { ...decision, remainingMs: undefined } },
          } : room);
          yield comparable === last ? ': keepalive\n\n' : `event: room\ndata: ${JSON.stringify(room)}\n\n`;
          last = comparable;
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
        if (lastPresence) await releasePresence(pool, id, connectionId).catch(() => {});
      }
    }

    return reply.type('text/event-stream').header('x-accel-buffering', 'no').send(Readable.from(events()));
  });
}
