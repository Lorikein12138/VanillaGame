import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import type { GameOptions, GameSummary } from '../shared/platform.ts';
import { legacyRiskGame } from '../shared/risk-300.ts';
import type { AdminAuth } from './admin-auth.ts';
import type { GameModule } from './game-module.ts';
import { registerGameOptions } from './game-options.ts';
import { HttpError, parse } from './schemas.ts';
import { legacyRiskModule, riskModule } from './risk-300.ts';

export const registeredGames: readonly GameModule[] = [legacyRiskModule, riskModule];

export function gameSummary(module: GameModule): GameSummary {
  const { id, version, default: isDefault, name, minPlayers, maxPlayers, cover } = module.summary;
  return { id, version, default: isDefault, name, minPlayers, maxPlayers, ...(cover ? { cover } : {}) };
}

type Connection = Pool | PoolClient;

interface GameSetting {
  game_id: string;
  enabled: boolean;
  disabled_generation: number;
}

export function gameDisabled() {
  return new HttpError(409, 'GAME_DISABLED', '管理员已停用此游戏，房间现已关闭访问。');
}

export async function createGameCatalog(pool: Pool, modules: readonly GameModule[]) {
  const versions = new Map<string, Map<string, GameModule>>();
  const defaults = new Map<string, GameModule>();
  const options = new Map<GameModule, GameOptions>();
  const summaries = modules.map(gameSummary);
  for (const module of modules) {
    const game = module.summary;
    const existing = versions.get(game.id) ?? new Map<string, GameModule>();
    if (!/^[a-z0-9][a-z0-9-]{0,119}$/.test(game.id) || !game.version || !game.name || existing.has(game.version)
      || (game.cover && !/^\/assets\/[\w-][\w.-]*\.(?:avif|webp|png|jpe?g)$/i.test(game.cover))
      || !Number.isSafeInteger(game.minPlayers) || !Number.isSafeInteger(game.maxPlayers)
      || game.minPlayers < 1 || game.maxPlayers < game.minPlayers || game.maxPlayers > 2_147_483_647) {
      throw new Error(`Invalid game registration ${game.id}@${game.version}`);
    }
    if (game.default) {
      if (defaults.has(game.id)) throw new Error(`Multiple default versions for ${game.id}`);
      defaults.set(game.id, module);
    }
    existing.set(game.version, module);
    versions.set(game.id, existing);
    options.set(module, registerGameOptions(module));
  }
  if (versions.size !== defaults.size) throw new Error('Each game needs a default version');
  const ids = [...versions.keys()];
  if (ids.length) {
    await pool.query('INSERT INTO game_settings (game_id) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING', [ids]);
  }

  function get(id: string, version: string) {
    return versions.get(id)?.get(version);
  }

  async function enabledGames() {
    if (!ids.length) return new Set<string>();
    const { rows } = await pool.query<GameSetting>('SELECT game_id, enabled FROM game_settings WHERE game_id = ANY($1)', [ids]);
    return new Set(rows.filter((row) => row.enabled).map((row) => row.game_id));
  }

  async function list() {
    const enabled = await enabledGames();
    return summaries.map((game) => ({ ...game, enabled: enabled.has(game.id) }));
  }

  async function publicGames() {
    const enabled = await enabledGames();
    return summaries.filter((game) => enabled.has(game.id)
      && (game.id !== legacyRiskGame.id || game.version !== legacyRiskGame.version));
  }

  async function requireEnabled(connection: Connection, gameId: string, lock = false) {
    const { rows: [setting] } = await connection.query<GameSetting>(
      `SELECT enabled, disabled_generation FROM game_settings WHERE game_id = $1 ${lock ? 'FOR SHARE' : ''}`, [gameId],
    );
    if (!setting?.enabled) throw gameDisabled();
    return setting.disabled_generation;
  }

  async function setEnabled(id: string, enabled: boolean) {
    if (!versions.has(id)) throw new HttpError(404, 'GAME_NOT_FOUND', '未找到这个游戏。');
    await pool.query(`UPDATE game_settings SET enabled = $2,
      disabled_generation = disabled_generation + CASE WHEN enabled AND NOT $2 THEN 1 ELSE 0 END
      WHERE game_id = $1`, [id, enabled]);
    return list();
  }

  return { get, getDefault: (id: string) => defaults.get(id), optionsFor: (game: GameModule) => options.get(game)!,
    list, publicGames, requireEnabled, setEnabled };
}

export type GameCatalog = Awaited<ReturnType<typeof createGameCatalog>>;

export function gameRoutes(app: FastifyInstance, catalog: GameCatalog, auth: AdminAuth) {
  app.get('/api/games', async () => ({ games: await catalog.publicGames() }));

  app.get('/api/admin/games', async (request) => {
    await auth.requireAdmin(request);
    return { games: await catalog.list() };
  });

  app.patch<{ Params: { id: string } }>('/api/admin/games/:id', async (request) => {
    await auth.requireAdmin(request);
    const { enabled } = parse(z.strictObject({ enabled: z.boolean() }), request.body);
    return { games: await catalog.setEnabled(request.params.id, enabled) };
  });
}
