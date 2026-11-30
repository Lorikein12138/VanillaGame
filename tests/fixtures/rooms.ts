import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { GameSummary } from '../../src/shared/platform.ts';
import { createApp } from '../../src/server/app.ts';
import { bootstrapAdmin } from '../../src/server/admin-auth.ts';
import { readConfig } from '../../src/server/config.ts';
import { connect, migrate } from '../../src/server/database.ts';
import { defineGame } from '../../src/server/game-module.ts';
import type { GameModule } from '../../src/server/game-module.ts';
import type { MailMessage } from '../../src/server/settings.ts';
import { hashPassword } from '../../src/server/security.ts';
import { z } from 'zod';

export const fixtureGame: GameSummary = { id: 'room-fixture', version: '2', default: true, name: '房间验收模块', minPlayers: 2, maxPlayers: 4 };
export const olderFixtureGame: GameSummary = { ...fixtureGame, version: '1', default: false };
export const fixtureAdmin = { email: 'room-admin@example.com', password: 'room-integration-admin-fixture' };
export const fixturePlayer = { email: 'room-player@example.com', password: 'room-integration-player-fixture' };
export const fixturePlayerName = '验收玩家';

export async function seedFixturePlayer(pool: Pool) {
  await pool.query(`INSERT INTO principals (id, kind, display_name, email, password_hash, verified_at)
    VALUES ($1, 'account', $2, $3, $4, now())`,
  [randomUUID(), fixturePlayerName, fixturePlayer.email, await hashPassword(fixturePlayer.password)]);
}

const fixtureState = z.strictObject({
  count: z.number().int().nonnegative(),
  marks: z.array(z.string()),
  serverOnly: z.literal('fixture-server-only'),
});
const countMove = z.strictObject({ operation: z.literal('count'), step: z.literal(1) });

export const roomFixtureModules = [olderFixtureGame, fixtureGame].map((game) => defineGame(game, {
  parseState: (state) => fixtureState.parse(state),
  parseMove: (move) => countMove.safeParse(move).data,
  setup: ({ seats, random }) => ({
    count: 0,
    marks: seats.map(({ seat }) => `密签 ${seat}-${Math.floor(random() * 1_000_000)}`),
    serverOnly: 'fixture-server-only',
  }),
  applyMove(state, { step }, actor, { seats }) {
    if (seats[state.count]?.id !== actor.id) return { ok: false };
    return { ok: true, state: { ...state, count: state.count + step } };
  },
  viewerState(state, actor, seats) {
    const canAct = seats[state.count]?.id === actor.id;
    const turn = state.count === seats.length ? '计数完成。' : canAct ? '轮到你。' : '等待其他玩家。';
    const mark = state.marks[seats.findIndex(({ id }) => id === actor.id)];
    return {
      summary: `验收版本 ${game.version} · 计数 ${state.count} · ${turn} 你的${mark}`,
      actions: canAct ? [{ id: 'count', label: '推进验收计数', move: { operation: 'count', step: 1 } }] : [],
      details: { mark },
    };
  },
  getResult: (state, seats) => state.count === seats.length ? seats.map(({ id }, index) => ({
    playerId: id, outcome: index === seats.length - 1 ? 'win' : 'loss',
  })) : null,
}));

export async function startRoomFixture(
  serveWeb = false, gameModules: readonly GameModule[] | 'registered' = roomFixtureModules, prepare?: (pool: Pool) => Promise<void>,
) {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (!databaseUrl) throw new Error('Set TEST_DATABASE_URL to a PostgreSQL database dedicated to tests.');
  const root = connect(databaseUrl);
  const schema = `vg_rooms_${randomUUID().replaceAll('-', '')}`;
  const testUrl = new URL(databaseUrl);
  testUrl.searchParams.set('options', `-c search_path=${schema}`);
  let pool = connect(testUrl.href);
  let app: FastifyInstance | undefined;
  let created = false;
  const outbox: MailMessage[] = [];
  const config = readConfig({
    NODE_ENV: serveWeb ? 'production' : 'test',
    DATABASE_URL: testUrl.href,
    PUBLIC_URL: 'http://127.0.0.1',
  });

  async function listen(modules: typeof gameModules, port = 0) {
    app = await createApp({
      config, pool, gameModules: modules === 'registered' ? undefined : modules,
      webRoot: new URL('../../dist/web/', import.meta.url),
      async deliverMail(_settings, _password, message) { outbox.push(message); },
    });
    const origin = await app.listen({ host: '127.0.0.1', port });
    config.publicUrl = new URL(origin);
    return origin;
  }

  async function close() {
    try {
      await app?.close();
    } finally {
      try {
        await pool.end();
        if (created) await root.query(`DROP SCHEMA ${schema} CASCADE`);
      } finally {
        await root.end();
      }
    }
  }

  try {
    await root.query(`CREATE SCHEMA ${schema}`);
    created = true;
    await prepare?.(pool);
    await migrate(pool);
    await bootstrapAdmin(pool, fixtureAdmin);
    const origin = await listen(gameModules);
    async function restart(modules = gameModules) {
      await app?.close();
      app = undefined;
      await pool.end();
      pool = connect(testUrl.href);
      await listen(modules, Number(config.publicUrl.port));
    }
    return { get app() { return app!; }, origin, get pool() { return pool; }, outbox, restart, close };
  } catch (error) {
    await close();
    throw error;
  }
}
