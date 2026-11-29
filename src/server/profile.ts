import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { OwnResults, Result, Results } from '../shared/platform.ts';
import type { Auth } from './auth.ts';
import { displayName, HttpError, parse } from './schemas.ts';

interface ResultRow {
  display_name: string;
  match_id: string | null;
  game_id: string;
  game_name: string;
  finished_at: Date;
  outcome: Result['outcome'];
}

async function readResults(pool: Pool, playerId: string, viewerId: string | null): Promise<Results> {
  const { rows } = await pool.query<ResultRow>(`SELECT p.display_name, mr.* FROM principals p
    LEFT JOIN LATERAL (
      SELECT r.match_id, r.game_id, r.game_name, r.finished_at, rp.outcome
      FROM result_players rp JOIN match_results r ON r.match_id = rp.match_id
      WHERE rp.principal_id = p.id ORDER BY r.finished_at DESC, r.match_id LIMIT 100
    ) mr ON true
    WHERE p.id = $1 AND p.kind = 'account' AND (p.results_public OR p.id = $2)
    ORDER BY mr.finished_at DESC, mr.match_id`, [playerId, viewerId]);
  if (!rows.length) throw new HttpError(404, 'RESULTS_UNAVAILABLE', '此玩家的战绩不可查看。');
  return {
    displayName: rows[0].display_name,
    results: rows.flatMap((row) => row.match_id ? [{
      matchId: row.match_id,
      gameId: row.game_id,
      gameName: row.game_name,
      finishedAt: row.finished_at.toISOString(),
      outcome: row.outcome,
    }] : []),
  };
}

export function profileRoutes(app: FastifyInstance, pool: Pool, auth: Auth) {
  app.get('/api/me', async (request) => ({ player: await auth.requirePlayer(request) }));
  app.patch('/api/me', async (request) => {
    const player = await auth.requirePlayer(request);
    const input = parse(z.strictObject({ displayName: displayName.optional(), resultsPublic: z.boolean().optional() }), request.body);
    if (player.kind === 'guest' && input.resultsPublic !== undefined) {
      throw new HttpError(403, 'ACCOUNT_REQUIRED', '注册账号后可以设置战绩可见性。');
    }
    const { rows: [row] } = await pool.query<{ display_name: string; results_public: boolean }>(`UPDATE principals
      SET display_name = COALESCE($2, display_name), results_public = COALESCE($3, results_public)
      WHERE id = $1 RETURNING display_name, results_public`, [player.id, input.displayName, input.resultsPublic]);
    return { player: { ...player, displayName: row.display_name, resultsPublic: row.results_public } };
  });

  app.get('/api/me/results', async (request): Promise<OwnResults> => {
    const player = await auth.requirePlayer(request);
    if (player.kind === 'guest') return { viewerId: player.id, displayName: player.displayName, results: [] };
    return { viewerId: player.id, ...await readResults(pool, player.id, player.id) };
  });

  app.get('/api/users/:id/results', async (request) => {
    const { id } = parse(z.strictObject({ id: z.uuid() }), request.params);
    const viewer = await auth.identify(request);
    return readResults(pool, id, viewer?.id ?? null);
  });
}
