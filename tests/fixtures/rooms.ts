import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { GameSummary } from '../../src/shared/platform.ts';
import { createApp } from '../../src/server/app.ts';
import { bootstrapAdmin } from '../../src/server/auth.ts';
import { readConfig } from '../../src/server/config.ts';
import { connect, migrate } from '../../src/server/database.ts';

export const fixtureGame: GameSummary = { id: 'room-fixture', version: '2', default: true, name: '房间验收模块', minPlayers: 2, maxPlayers: 4 };
export const olderFixtureGame: GameSummary = { ...fixtureGame, version: '1', default: false };
export const fixtureAdmin = { email: 'room-admin@example.com', password: 'room-integration-admin-fixture' };

export async function startRoomFixture(serveWeb = false) {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (!databaseUrl) throw new Error('Set TEST_DATABASE_URL to a PostgreSQL database dedicated to tests.');
  const root = connect(databaseUrl);
  const schema = `vg_rooms_${randomUUID().replaceAll('-', '')}`;
  const testUrl = new URL(databaseUrl);
  testUrl.searchParams.set('options', `-c search_path=${schema}`);
  const pool = connect(testUrl.href);
  let app: FastifyInstance | undefined;
  let created = false;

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
    await migrate(pool);
    const config = readConfig({
      NODE_ENV: serveWeb ? 'production' : 'test',
      DATABASE_URL: testUrl.href,
      PUBLIC_URL: 'http://127.0.0.1',
    });
    await bootstrapAdmin(pool, fixtureAdmin);
    app = await createApp({
      config, pool, gameModules: [olderFixtureGame, fixtureGame],
      webRoot: new URL('../../dist/web/', import.meta.url),
    });
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    config.publicUrl = new URL(origin);
    return { app, origin, pool, close };
  } catch (error) {
    await close();
    throw error;
  }
}
