import { randomInt, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { resultOutcomes } from '../shared/platform.ts';
import type { GameOptionValues, JsonValue, MatchPhase, MatchView, Result, ResumeAction } from '../shared/platform.ts';
import type { GameModule, GameOutcome, GameSeat } from './game-module.ts';
import { HttpError } from './schemas.ts';

export interface MatchState {
  id: string;
  hostId: string;
  phase: MatchPhase;
  pauseEpoch: number;
  inviteRevision: number | null;
  deadline: string | null;
  expired: boolean;
  state: JsonValue;
  finish: { at: string; gameName: string; seat: SeatResult } | null;
}

interface SeatResult {
  outcome: Result['outcome'];
  recordLocally: boolean;
}

interface CommandKey {
  commandId: string;
  expectedRevision: number;
}

export interface MoveCommand extends CommandKey {
  action: 'move';
  move: JsonValue;
}

export type ResumeCommand = CommandKey & { action: ResumeAction };

export const matchSnapshot = `CASE WHEN m.id IS NOT NULL THEN jsonb_build_object(
  'id', m.id, 'hostId', m.host_id, 'phase', m.phase, 'pauseEpoch', m.pause_epoch,
  'inviteRevision', m.resume_invite_revision,
  'deadline', m.pause_expires_at, 'expired', COALESCE(m.pause_expires_at <= clock_timestamp(), false),
  'state', m.state, 'finish', CASE WHEN m.finished_at IS NOT NULL THEN jsonb_build_object(
    'at', m.finished_at, 'gameName', mr.game_name, 'seat', m.seat_results -> ($2::uuid::text)
  ) END
) END AS match`;
export const matchForPlayer = `LEFT JOIN matches m ON m.room_id = r.id
  LEFT JOIN match_results mr ON mr.match_id = m.id`;

function gameContext(seats: readonly GameSeat[]) {
  return { seats, now: Date.now(), random: () => randomInt(2 ** 32) / 2 ** 32 };
}

export function matchView(match: MatchState, game: GameModule, actorId: string, seats: readonly GameSeat[]): MatchView {
  const actor = seats.find((seat) => seat.id === actorId);
  if (!actor) throw new Error('Match viewer has no locked seat');
  const { summary, actions, details, cardPlay } = game.view(match.state, actor, seats);
  const view = {
    summary,
    actions: match.finish ? [] : actions.map(({ id, label, move }) => ({ id, label, move })),
    details,
    cardPlay: cardPlay && { hand: cardPlay.hand.map(({ id, label, actionId, targetActions }) => ({
      id, label, actionId: match.finish ? undefined : actionId,
      targetActions: match.finish ? undefined : targetActions?.map(({ targetId, actionId }) => ({ targetId, actionId })),
    })) },
  };
  if (!match.finish) return { id: match.id, status: 'active', view };
  const { at, gameName, seat } = match.finish;
  if (!seat || !gameName) throw new Error('Finished match is missing a seat result');
  return {
    id: match.id, status: 'finished', view, recordLocally: seat.recordLocally,
    result: {
      matchId: match.id, gameId: game.summary.id, gameName,
      outcome: seat.outcome, finishedAt: new Date(at).toISOString(),
    },
  };
}

export async function startMatch(
  client: PoolClient, roomId: string, hostId: string, game: GameModule, seats: readonly GameSeat[], options: GameOptionValues,
): Promise<MatchState> {
  const id = randomUUID();
  const state = game.setup({ ...gameContext(seats), options: Object.freeze(options) });
  await client.query('INSERT INTO matches (id, room_id, host_id, state) VALUES ($1, $2, $3, $4::jsonb)',
    [id, roomId, hostId, JSON.stringify(state)]);
  return { id, hostId, phase: 'active', pauseEpoch: 0, inviteRevision: null, deadline: null, expired: false, state, finish: null };
}

async function settle(
  client: PoolClient, match: MatchState, game: GameModule, outcomes: readonly GameOutcome[],
  actorId: string, seats: readonly GameSeat[],
) {
  const byPlayer = new Map(outcomes.map(({ playerId, outcome }) => [playerId, outcome]));
  if (outcomes.length !== seats.length || seats.some(({ id }) => !resultOutcomes.some((outcome) => outcome === byPlayer.get(id)))) {
    throw new Error('Game results must include one valid outcome per locked seat');
  }
  // Classify each seat at settlement, even if a guest later upgrades to an account.
  const { rows: principals } = await client.query<{ id: string; kind: 'guest' | 'account' }>(
    'SELECT id, kind FROM principals WHERE id = ANY($1::uuid[]) ORDER BY id FOR SHARE', [seats.map(({ id }) => id)],
  );
  const seatResults = Object.fromEntries<SeatResult>(principals.map(({ id, kind }) => [id, {
    outcome: byPlayer.get(id)!, recordLocally: kind === 'guest',
  }]));
  const { rows: [finish] } = await client.query<{ finished_at: Date }>(`UPDATE matches
    SET finished_at = GREATEST(created_at, clock_timestamp()), seat_results = $2::jsonb, resume_invite_revision = NULL
    WHERE id = $1 RETURNING finished_at`, [match.id, JSON.stringify(seatResults)]);
  await client.query(`INSERT INTO match_results (match_id, game_id, game_name, finished_at)
    SELECT id, $2, $3, finished_at FROM matches WHERE id = $1`, [match.id, game.summary.id, game.summary.name]);
  const accounts = principals.filter(({ kind }) => kind === 'account');
  if (accounts.length) await client.query(`INSERT INTO result_players (match_id, principal_id, outcome)
    SELECT $1, seat.id, seat.outcome FROM unnest($2::uuid[], $3::text[]) AS seat(id, outcome)`,
  [match.id, accounts.map(({ id }) => id), accounts.map(({ id }) => byPlayer.get(id))]);
  match.finish = { at: finish.finished_at.toISOString(), gameName: game.summary.name, seat: seatResults[actorId] };
  match.inviteRevision = null;
}

export async function checkCommand(
  client: PoolClient, matchId: string, actorId: string, revision: number, command: MoveCommand | ResumeCommand,
) {
  const { action, commandId, expectedRevision } = command;
  const payload = action === 'move' ? command.move : null;
  const params = [matchId, actorId, commandId, expectedRevision, JSON.stringify(payload), action];
  const { rows: [receipt] } = await client.query<{ same: boolean }>(`
    SELECT expected_revision = $4 AND move = $5::jsonb AND action = $6 AS same
    FROM match_commands WHERE match_id = $1 AND principal_id = $2 AND command_id = $3`, params);
  if (receipt) {
    if (!receipt.same) throw new HttpError(409, 'COMMAND_ID_REUSED', '操作编号已经用于另一条指令。');
    return null;
  }
  if (expectedRevision !== revision) throw new HttpError(409, 'STALE_REVISION', '对局有更新，请根据新状态操作。');
  return params;
}

export async function recordCommand(client: PoolClient, params: NonNullable<Awaited<ReturnType<typeof checkCommand>>>) {
  await client.query(`INSERT INTO match_commands (match_id, principal_id, command_id, expected_revision, move, action)
    VALUES ($1, $2, $3, $4, $5::jsonb, $6)`, params);
}

export function requireMatch(match: MatchState | null): asserts match is MatchState {
  if (!match) throw new HttpError(409, 'MATCH_NOT_STARTED', '请等待房主开局。');
}

export async function moveMatch(
  client: PoolClient, match: MatchState, game: GameModule, seats: readonly GameSeat[],
  actorId: string, revision: number, command: MoveCommand,
) {
  const actor = seats.find((seat) => seat.id === actorId);
  if (!actor) throw new Error('Match actor has no locked seat');
  const receipt = await checkCommand(client, match.id, actorId, revision, command);
  if (!receipt) return false;
  if (match.finish) throw new HttpError(409, 'MATCH_FINISHED', '此局已经结束。');

  const applied = game.move(match.state, command.move, actor, gameContext(seats));
  if (!applied.ok) throw new HttpError(409, 'INVALID_MOVE', '这一步不符合当前对局规则。');
  match.state = applied.state;
  await client.query('UPDATE matches SET state = $2::jsonb WHERE id = $1', [match.id, JSON.stringify(match.state)]);
  const outcomes = game.result(match.state, seats);
  if (outcomes) await settle(client, match, game, outcomes, actorId, seats);
  await recordCommand(client, receipt);
  return true;
}
