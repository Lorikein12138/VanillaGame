import { randomInt, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { resultOutcomes } from '../shared/platform.ts';
import type { GameNotice, GameOptionValues, GameView, JsonValue, MatchParticipant, MatchView, Result, RoomMember } from '../shared/platform.ts';
import type { AutomationReason, GameModule, GameOutcome, GameSeat } from './game-module.ts';
import { HttpError } from './schemas.ts';

export interface MatchState {
  id: string;
  hostId: string;
  createdAt: string;
  cancelledAt: string | null;
  closeAfterFinish: boolean;
  state: JsonValue;
  decisionActorId?: string | null;
  decisionOpenedAt?: string | null;
  decisionDeadline?: string | null;
  botExecuteAt?: string | null;
  decisionSampleMs?: number | null;
  finish: { at: string; gameName: string; seats: Record<string, SeatResult>; legacyNames?: Record<string, string> } | null;
}

type LockedSeat = Pick<RoomMember, 'id' | 'seat' | 'name' | 'isBot'>;

interface SeatResult {
  outcome: Result['outcome'];
  recordLocally: boolean;
  notices?: readonly GameNotice[];
  participant?: Omit<LockedSeat, 'id'>;
}

interface CommandKey {
  commandId: string;
  expectedRevision: number;
}

export interface MoveCommand extends CommandKey {
  action: 'move';
  matchId?: string;
  presenceGeneration?: number;
  move: JsonValue;
}

const sampleDecision = `CASE WHEN m.decision_deadline_at IS NOT NULL THEN
  GREATEST(0, CEIL(EXTRACT(EPOCH FROM (m.decision_deadline_at - clock_timestamp())) * 1000))::integer END`;

export const matchSnapshot = `CASE WHEN m.id IS NOT NULL THEN jsonb_build_object(
  'id', m.id, 'hostId', m.host_id, 'createdAt', m.created_at, 'cancelledAt', m.cancelled_at,
  'state', m.state, 'closeAfterFinish', m.close_after_finish, 'decisionActorId', m.decision_actor_id, 'decisionOpenedAt', m.decision_opened_at,
  'decisionDeadline', m.decision_deadline_at, 'botExecuteAt', m.bot_execute_at,
  'decisionSampleMs', ${sampleDecision},
  'finish', CASE WHEN m.finished_at IS NOT NULL THEN jsonb_build_object(
    'at', m.finished_at, 'gameName', mr.game_name, 'seats', m.seat_results,
    'legacyNames', (
      SELECT jsonb_object_agg(p.id, p.display_name)
      FROM jsonb_each(m.seat_results) result JOIN principals p ON p.id = result.key::uuid
      WHERE NOT (result.value ? 'participant')
    )
  ) END
) END AS match`;
export const matchJoin = `LEFT JOIN matches m ON m.room_id = r.id
  LEFT JOIN match_results mr ON mr.match_id = m.id`;

function gameContext(seats: readonly GameSeat[], automatic?: AutomationReason) {
  return { seats, now: Date.now(), random: () => randomInt(2 ** 32) / 2 ** 32, automatic };
}

export async function setDecision(
  client: PoolClient, match: MatchState, game: GameModule, seats: readonly GameSeat[],
) {
  if (!game.automation) return;
  const decision = !match.finish && game.automation.decision(match.state, seats);
  const duration = decision ? decision.seconds * 1000 : null;
  const { rows: [times] } = await client.query<{ opened: Date | null; deadline: Date | null; remaining_ms: number | null }>(`
    WITH tick AS (SELECT clock_timestamp() AS now)
    UPDATE matches m SET decision_actor_id = $2,
      decision_opened_at = CASE WHEN $2::uuid IS NOT NULL THEN tick.now END,
      decision_deadline_at = CASE WHEN $2::uuid IS NOT NULL THEN tick.now + $3::integer * interval '1 millisecond' END,
      bot_execute_at = CASE WHEN EXISTS (SELECT 1 FROM principals p WHERE p.id = $2 AND p.bot_room_id = m.room_id)
        THEN tick.now + $4::integer * interval '1 millisecond' END
    FROM tick WHERE m.id = $1 RETURNING decision_opened_at AS opened, decision_deadline_at AS deadline,
      ${sampleDecision} AS remaining_ms`,
  [match.id, decision ? decision.actorId : null, duration, randomInt(1000, 3001)]);
  match.decisionActorId = decision ? decision.actorId : null;
  match.decisionOpenedAt = times.opened?.toISOString() ?? null;
  match.decisionDeadline = times.deadline?.toISOString() ?? null;
  match.decisionSampleMs = times.remaining_ms;
}

function readonlyView(game: GameModule, state: JsonValue, actorId: string, participants: readonly LockedSeat[]): GameView {
  const seats = participants.map(({ id, seat }) => ({ id, seat }));
  const actor = seats.find(({ id }) => id === actorId);
  if (!actor) throw new Error('Match viewer has no locked seat');
  const { summary, details, cardPlay, notices } = game.view(state, actor, seats);
  return { summary, details, cardPlay: cardPlay && { hand: cardPlay.hand.map(({ id, label }) => ({ id, label })) }, notices, actions: [] };
}

export function matchView(match: MatchState, game: GameModule, actorId: string, members: readonly RoomMember[], roomStillLocked: boolean): MatchView {
  if (match.cancelledAt) {
    const participants = members.map(({ id, seat, name, isBot }) => ({ id, seat, name, isBot }));
    return {
      id: match.id, status: 'cancelled', view: { ...readonlyView(game, match.state, actorId, participants), summary: '房主已退出，游戏结束。' },
      ending: { startedAt: new Date(match.createdAt).toISOString(), endedAt: new Date(match.cancelledAt).toISOString(), participants },
    };
  }
  if (match.finish) {
    const { at, gameName, seats: results, legacyNames } = match.finish;
    const seat = results[actorId];
    if (!seat || !gameName) throw new Error('Finished match is missing a seat result');
    const locked = Object.entries(results).flatMap(([id, { participant }]) => participant ? [{ id, ...participant }] : [])
      .sort((a, b) => a.seat - b.seat);
    // Old results did not store locked seats. Once the room returns to waiting, its roster can change.
    const hasOriginalSeats = roomStillLocked && members.length === Object.keys(results).length && members.every(({ id }) => results[id]);
    const finalSeats = locked.length === Object.keys(results).length ? locked
      : hasOriginalSeats ? members.map(({ id, seat, name, isBot }) => ({ id, seat, name, isBot })) : undefined;
    const participants: MatchParticipant[] = finalSeats
      ? finalSeats.map((participant) => ({ ...participant, outcome: results[participant.id].outcome }))
      : Object.entries(results).map(([id, { outcome }]) => ({ id, name: legacyNames?.[id], outcome }));
    const endedAt = new Date(at).toISOString();
    const view = finalSeats ? readonlyView(game, match.state, actorId, finalSeats) : { summary: '游戏结束', actions: [] };
    return {
      id: match.id, status: 'finished', view: { ...view, notices: seat.notices }, recordLocally: seat.recordLocally,
      returnToLobby: match.closeAfterFinish || undefined,
      ending: { startedAt: new Date(match.createdAt).toISOString(), endedAt, participants },
      result: {
        matchId: match.id, gameId: game.summary.id, gameName,
        outcome: seat.outcome, finishedAt: endedAt,
      },
    };
  }
  const seats = members.map(({ id, seat }) => ({ id, seat }));
  const actor = seats.find((seat) => seat.id === actorId);
  if (!actor) throw new Error('Match viewer has no locked seat');
  const { summary, actions, details, cardPlay, notices } = game.view(match.state, actor, seats);
  const view = {
    summary,
    actions: actions.map(({ id, label, move }) => ({ id, label, move })),
    details,
    notices,
    cardPlay: cardPlay && { hand: cardPlay.hand.map(({ id, label, actionId, targetActions }) => ({
      id, label, actionId,
      targetActions: targetActions?.map(({ targetId, actionId }) => ({ targetId, actionId })),
    })) },
  };
  return { id: match.id, status: 'active', view,
    decision: match.decisionActorId && match.decisionDeadline ? {
      actorId: match.decisionActorId, deadline: new Date(match.decisionDeadline).toISOString(),
      remainingMs: match.decisionSampleMs ?? undefined,
    } : undefined };
}

export async function startMatch(
  client: PoolClient, roomId: string, hostId: string, game: GameModule, seats: readonly GameSeat[], options: GameOptionValues,
): Promise<MatchState> {
  const id = randomUUID();
  const state = game.setup({ ...gameContext(seats), options: Object.freeze(options) });
  const { rows: [created] } = await client.query<{ created_at: Date }>(
    'INSERT INTO matches (id, room_id, host_id, state) VALUES ($1, $2, $3, $4::jsonb) RETURNING created_at',
    [id, roomId, hostId, JSON.stringify(state)]);
  const match: MatchState = { id, hostId, createdAt: created.created_at.toISOString(), cancelledAt: null, closeAfterFinish: false, state, finish: null };
  await setDecision(client, match, game, seats);
  return match;
}

async function settle(
  client: PoolClient, match: MatchState, game: GameModule, outcomes: readonly GameOutcome[],
  seats: readonly GameSeat[],
) {
  const byPlayer = new Map(outcomes.map(({ playerId, outcome }) => [playerId, outcome]));
  if (outcomes.length !== seats.length || seats.some(({ id }) => !resultOutcomes.some((outcome) => outcome === byPlayer.get(id)))) {
    throw new Error('Game results must include one valid outcome per locked seat');
  }
  // Classify each seat at settlement, even if a guest later upgrades to an account.
  const { rows: principals } = await client.query<{ id: string; display_name: string; kind: 'guest' | 'account'; bot_room_id: string | null }>(
    'SELECT id, display_name, kind, bot_room_id FROM principals WHERE id = ANY($1::uuid[]) ORDER BY id FOR SHARE', [seats.map(({ id }) => id)],
  );
  const identities = new Map(principals.map((principal) => [principal.id, principal]));
  const seatResults = Object.fromEntries<SeatResult>(seats.map((seat) => {
    const { kind, bot_room_id, display_name } = identities.get(seat.id)!;
    return [seat.id, {
      outcome: byPlayer.get(seat.id)!, recordLocally: kind === 'guest' && !bot_room_id,
      participant: { name: display_name, seat: seat.seat, isBot: Boolean(bot_room_id) },
      notices: game.view(match.state, seat, seats).notices,
    }];
  }));
  const { rows: [finish] } = await client.query<{ finished_at: Date }>(`UPDATE matches
    SET finished_at = GREATEST(created_at, clock_timestamp()), seat_results = $2::jsonb
    WHERE id = $1 RETURNING finished_at`, [match.id, JSON.stringify(seatResults)]);
  await client.query(`INSERT INTO match_results (match_id, game_id, game_name, finished_at)
    SELECT id, $2, $3, finished_at FROM matches WHERE id = $1`, [match.id, game.summary.id, game.summary.name]);
  const accounts = principals.filter(({ kind }) => kind === 'account');
  if (accounts.length) await client.query(`INSERT INTO result_players (match_id, principal_id, outcome)
    SELECT $1, seat.id, seat.outcome FROM unnest($2::uuid[], $3::text[]) AS seat(id, outcome)`,
  [match.id, accounts.map(({ id }) => id), accounts.map(({ id }) => byPlayer.get(id))]);
  match.finish = { at: finish.finished_at.toISOString(), gameName: game.summary.name, seats: seatResults };
}

export async function checkCommand(
  client: PoolClient, matchId: string, actorId: string, revision: number, command: MoveCommand,
) {
  const { commandId, expectedRevision, move } = command;
  const params = [matchId, actorId, commandId, expectedRevision, JSON.stringify(move)];
  const { rows: [receipt] } = await client.query<{ same: boolean }>(`
    SELECT expected_revision = $4 AND move = $5::jsonb AS same
    FROM match_commands WHERE match_id = $1 AND principal_id = $2 AND command_id = $3`, params);
  if (receipt) {
    if (!receipt.same) throw new HttpError(409, 'COMMAND_ID_REUSED', '操作编号已经用于另一条指令。');
    return null;
  }
  if (expectedRevision !== revision) throw new HttpError(409, 'STALE_REVISION', '对局有更新，请根据新状态操作。');
  return params;
}

export async function recordCommand(client: PoolClient, params: NonNullable<Awaited<ReturnType<typeof checkCommand>>>) {
  await client.query(`INSERT INTO match_commands (match_id, principal_id, command_id, expected_revision, move)
    VALUES ($1, $2, $3, $4, $5::jsonb)`, params);
}

export function requireMatch(match: MatchState | null): asserts match is MatchState {
  if (!match) throw new HttpError(409, 'MATCH_NOT_STARTED', '请等待房主开局。');
}

export async function moveMatch(
  client: PoolClient, match: MatchState, game: GameModule, seats: readonly GameSeat[],
  actorId: string, revision: number, command: MoveCommand, automatic?: AutomationReason,
) {
  const actor = seats.find((seat) => seat.id === actorId);
  if (!actor) throw new Error('Match actor has no locked seat');
  const receipt = await checkCommand(client, match.id, actorId, revision, command);
  if (!receipt) return false;
  if (match.finish) throw new HttpError(409, 'MATCH_FINISHED', '此局已经结束。');
  if (!automatic && match.decisionDeadline) {
    const { rows: [clock] } = await client.query<{ expired: boolean }>(
      'SELECT $1::timestamptz <= clock_timestamp() AS expired', [match.decisionDeadline],
    );
    if (clock.expired) throw new HttpError(409, 'DECISION_EXPIRED', '行动时间已结束，请等待更新。');
  }

  const applied = game.move(match.state, command.move, actor, gameContext(seats, automatic));
  if (!applied.ok) throw new HttpError(409, 'INVALID_MOVE', '这一步不符合当前对局规则。');
  match.state = applied.state;
  await client.query('UPDATE matches SET state = $2::jsonb WHERE id = $1', [match.id, JSON.stringify(match.state)]);
  const outcomes = game.result(match.state, seats);
  if (outcomes) await settle(client, match, game, outcomes, seats);
  await setDecision(client, match, game, seats);
  await recordCommand(client, receipt);
  return true;
}

export function automatedMove(game: GameModule, match: MatchState, actor: GameSeat, seats: readonly GameSeat[], reason: AutomationReason) {
  return game.automation!.choose(game.view(match.state, actor, seats), actor, gameContext(seats, reason), reason);
}
