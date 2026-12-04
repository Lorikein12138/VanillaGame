import { readFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import pg from 'pg';
import type { Pool, PoolClient } from 'pg';

const migrations = [
  '001_foundation.sql', '002_rooms.sql', '003_matches.sql', '004_match_resume.sql',
  '005_game_options.sql', '006_room_member_lookup.sql', '007_room_numbers.sql', '008_game_automation.sql', '009_live_rooms.sql',
  '010_waiting_room_expiry.sql', '011_admin_accounts.sql', '012_match_departures.sql', '013_ai_takeover.sql',
];
const temporaryConnectionErrors = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'EAI_AGAIN',
  '57P01', '57P03', '53300',
]);

export function connect(databaseUrl: string) {
  return new pg.Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 3000 });
}

export async function waitForDatabase(pool: Pool) {
  const deadline = performance.now() + 25_000;
  for (;;) {
    try {
      const client = await pool.connect();
      client.release();
      return;
    } catch (error) {
      const temporary = error instanceof Error && (
        ('code' in error && typeof error.code === 'string' && temporaryConnectionErrors.has(error.code))
        || error.message === 'Connection terminated due to connection timeout'
      );
      const remaining = deadline - performance.now();
      if (!temporary || remaining <= 0) throw error;
      await setTimeout(Math.min(1000, remaining));
    }
  }
}

export async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const value = await work(client);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function migrate(pool: Pool) {
  await transaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(1321907525, 1)');
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY,
      installed_at timestamptz NOT NULL DEFAULT now()
    )`);
    for (const name of migrations) {
      const installed = await client.query('SELECT 1 FROM schema_migrations WHERE name = $1', [name]);
      if (installed.rowCount) continue;
      const sql = await readFile(new URL(`../../migrations/${name}`, import.meta.url), 'utf8');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
    }
  });
}

export async function databaseReady(pool: Pool) {
  const { rows } = await pool.query<{ installed: number }>(
    'SELECT count(*)::integer AS installed FROM schema_migrations WHERE name = ANY($1)', [migrations],
  );
  return rows[0].installed === migrations.length;
}
