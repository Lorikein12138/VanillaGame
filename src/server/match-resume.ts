import type { Pool, PoolClient } from 'pg';
import type { GameModule, GameSeat } from './game-module.ts';
import { checkCommand, recordCommand, requireMatch, setDecision } from './matches.ts';
import type { MatchState, ResumeCommand } from './matches.ts';
import { HttpError } from './schemas.ts';
import { transaction } from './database.ts';
import type { RoomVisibility } from '../shared/platform.ts';
import { issueRoomInvite } from './room-invites.ts';

type ResumeSeat = GameSeat & { returnedEpoch: number; isBot?: boolean };

export function resumeExpired() {
  return new HttpError(410, 'MATCH_RESUME_EXPIRED', '此对局的续局期限已过。');
}

export async function continueMatch(
  client: PoolClient, room: { id: string; visibility: RoomVisibility }, match: MatchState | null, game: GameModule, seats: ResumeSeat[],
  actorId: string, revision: number, command: ResumeCommand, pausedMatchHours?: number,
) {
  const roomId = room.id;
  requireMatch(match);
  if (match.hostId !== actorId) throw new HttpError(403, 'HOST_REQUIRED', '只有原房主可执行此操作。');
  const receipt = await checkCommand(client, match.id, actorId, revision, command);
  if (!receipt) return { changed: false };
  if (match.finish) throw new HttpError(409, 'MATCH_FINISHED', '此局已经结束。');
  const continuation = game.crossSession;
  if (!continuation) throw new HttpError(409, 'MATCH_RESUME_UNSUPPORTED', '这个版本不支持跨时间续局。');

  let code: string | undefined;
  const action = command.action;
  if (action === 'pause' && match.phase === 'active') {
    const { rows: [paused] } = await client.query<{ pause_epoch: number; pause_expires_at: Date; decision_remaining_ms: number | null }>(`UPDATE matches
      SET phase = 'paused', pause_epoch = pause_epoch + 1, resume_invite_revision = NULL,
          pause_expires_at = clock_timestamp() + make_interval(hours => $2),
          decision_remaining_ms = CASE WHEN decision_deadline_at IS NOT NULL THEN
            GREATEST(0, CEIL(EXTRACT(EPOCH FROM decision_deadline_at - clock_timestamp()) * 1000))::integer END,
          decision_deadline_at = NULL, decision_opened_at = NULL
      WHERE id = $1 RETURNING pause_epoch, pause_expires_at, decision_remaining_ms`, [match.id, pausedMatchHours]);
    match.phase = 'paused';
    match.pauseEpoch = paused.pause_epoch;
    match.inviteRevision = null;
    match.deadline = paused.pause_expires_at.toISOString();
    match.decisionRemaining = paused.decision_remaining_ms;
    match.decisionSampleMs = null;
    match.decisionDeadline = null;
    match.decisionOpenedAt = null;
    await client.query('UPDATE rooms SET invitation_digest = NULL WHERE id = $1', [roomId]);
    await client.query(`UPDATE room_members SET returned_epoch = $3 WHERE room_id = $1 AND
      (principal_id = $2 OR principal_id IN (SELECT id FROM principals WHERE bot_room_id = $1))`,
      [roomId, actorId, match.pauseEpoch]);
    for (const seat of seats) if (seat.id === actorId || seat.isBot) seat.returnedEpoch = match.pauseEpoch;
  } else if (action === 'resume' && match.phase === 'reopening') {
    const returning = seats.map(({ id, seat, returnedEpoch }) => ({ id, seat, returned: returnedEpoch === match.pauseEpoch }));
    if (continuation.restore) match.state = continuation.restore(match.state, returning);
    await client.query("UPDATE matches SET phase = 'active', pause_expires_at = NULL, state = $2::jsonb WHERE id = $1",
      [match.id, JSON.stringify(match.state)]);
    match.phase = 'active';
    match.deadline = null;
    await setDecision(client, match, game, seats, match.decisionRemaining);
  } else if ((action === 'reopen' && match.phase === 'paused') || (room.visibility === 'private' && action === 'rotate-resume-invite' && match.pauseEpoch > 0
      && (match.phase === 'reopening' || (match.phase === 'active' && seats.some((seat) => seat.returnedEpoch !== match.pauseEpoch))))) {
    if (action === 'reopen') match.phase = 'reopening';
    match.inviteRevision = revision + 1;
    await client.query('UPDATE matches SET phase = $2, resume_invite_revision = $3 WHERE id = $1',
      [match.id, match.phase, match.inviteRevision]);
    if (room.visibility === 'private') code = await issueRoomInvite(client, roomId);
  } else {
    throw new HttpError(409, 'MATCH_PHASE_CHANGED', '当前对局状态无法执行此操作。');
  }

  await recordCommand(client, receipt);
  return { changed: true, code };
}

export async function clearExpiredMatches(pool: Pool) {
  return transaction(pool, async (client) => {
    const { rows } = await client.query<{ id: string }>(`SELECT r.id FROM matches m
      JOIN rooms r ON r.id = m.room_id
      WHERE m.pause_expires_at <= statement_timestamp()
      ORDER BY m.pause_expires_at, m.room_id LIMIT 32 FOR UPDATE OF r SKIP LOCKED`);
    if (!rows.length) return [];
    // The candidate query can wait for a newer row version. Recheck the match after locking its room.
    const { rows: removed } = await client.query<{ id: string }>(`DELETE FROM rooms r USING matches m
      WHERE r.id = ANY($1::uuid[]) AND m.room_id = r.id AND m.finished_at IS NULL
        AND m.phase IN ('paused', 'reopening') AND m.pause_expires_at <= clock_timestamp()
      RETURNING r.id`, [rows.map(({ id }) => id)]);
    return removed.map(({ id }) => id);
  });
}
