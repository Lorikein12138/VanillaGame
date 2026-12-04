import type { Pool } from 'pg';
import { transaction } from './database.ts';

// The choice clock is owned by the game. These shorter delays only control when AI may act.
const reconnectGraceMs = 2800;
const presenceLeaseMs = 7000;
export const waitingRoomGrace = `interval '5 minutes'`;

export interface AutomationCandidate {
  room_id: string;
  match_id: string;
  game_id: string;
  actor_id: string;
  revision: number;
}

export async function waitingDecisions(pool: Pool) {
  const { rows } = await pool.query<AutomationCandidate>(`
    SELECT m.room_id, m.id AS match_id, r.game_id, m.decision_actor_id AS actor_id, r.revision
    FROM matches m JOIN rooms r ON r.id = m.room_id JOIN game_settings g ON g.game_id = r.game_id AND g.enabled
    JOIN room_members seat ON seat.room_id = r.id AND seat.principal_id = m.decision_actor_id
    JOIN principals p ON p.id = seat.principal_id
    WHERE r.status = 'started' AND m.finished_at IS NULL AND m.cancelled_at IS NULL AND m.decision_deadline_at IS NOT NULL
      AND (
        m.decision_deadline_at <= statement_timestamp()
        OR (p.bot_room_id IS NOT NULL AND m.bot_execute_at <= statement_timestamp())
        OR (p.bot_room_id IS NULL AND m.decision_opened_at <= statement_timestamp() - $1::integer * interval '1 millisecond'
          AND NOT EXISTS (
            SELECT 1 FROM room_presence presence
            WHERE presence.room_id = m.room_id AND presence.principal_id = m.decision_actor_id
              AND presence.expires_at > statement_timestamp()
          ))
      )
    ORDER BY m.decision_deadline_at, m.room_id LIMIT 32`, [reconnectGraceMs]);
  return rows;
}

export function acquirePresence(pool: Pool, roomId: string, actorId: string, connectionId: string, generation: number, matchId?: string) {
  return transaction(pool, async (client) => {
    // A connection returning ownership and an automated move serialize on the same room.
    await client.query('SELECT id FROM rooms WHERE id = $1 FOR UPDATE', [roomId]);
    await client.query(`WITH renewed AS (
      INSERT INTO room_presence (room_id, principal_id, connection_id, expires_at)
      SELECT rm.room_id, rm.principal_id, $3, clock_timestamp() + $5::integer * interval '1 millisecond'
      FROM room_members rm JOIN rooms r ON r.id = rm.room_id
      JOIN principals p ON p.id = rm.principal_id
      WHERE rm.room_id = $1 AND rm.principal_id = $2 AND r.status <> 'closed' AND p.bot_room_id IS NULL
        AND rm.presence_generation = $4 AND (r.status <> 'waiting' OR r.waiting_idle_deadline_at > clock_timestamp())
        AND NOT EXISTS (SELECT 1 FROM matches m WHERE m.room_id = r.id AND m.host_id = $2 AND m.close_after_finish)
        AND ($6::uuid IS NULL OR EXISTS (SELECT 1 FROM matches m WHERE m.room_id = r.id AND m.id = $6))
        AND (NOT rm.exited_match OR (r.status = 'started' AND EXISTS (
          SELECT 1 FROM matches m WHERE m.room_id = r.id AND m.id = $6 AND m.finished_at IS NULL AND m.cancelled_at IS NULL
        )))
      ON CONFLICT (room_id, principal_id, connection_id) DO UPDATE SET expires_at = EXCLUDED.expires_at
      RETURNING room_id, expires_at
    ), resumed AS (
      UPDATE room_members rm SET exited_match = false, ai_takeover_match_id = NULL FROM renewed
      WHERE rm.room_id = renewed.room_id AND rm.principal_id = $2 AND (rm.exited_match OR rm.ai_takeover_match_id IS NOT NULL)
    )
    UPDATE rooms r SET waiting_idle_deadline_at = GREATEST(r.waiting_idle_deadline_at, renewed.expires_at + ${waitingRoomGrace})
    FROM renewed WHERE r.id = renewed.room_id AND r.status = 'waiting'`,
    [roomId, actorId, connectionId, generation, presenceLeaseMs, matchId ?? null]);
  });
}

export async function releasePresence(pool: Pool, roomId: string, connectionId: string) {
  // A normal page reload closes and opens its event stream in quick succession.
  await pool.query(`UPDATE room_presence
    SET expires_at = LEAST(expires_at, clock_timestamp() + $3::integer * interval '1 millisecond')
    WHERE room_id = $1 AND connection_id = $2`, [roomId, connectionId, reconnectGraceMs]);
}

export async function clearPresence(pool: Pool) {
  await pool.query('DELETE FROM room_presence WHERE expires_at <= statement_timestamp()');
}

export function automationReason({ bot, botReady, online, elapsed, expired }: {
  bot: boolean; botReady: boolean; online: boolean; elapsed: number; expired: boolean;
}) {
  if (bot && (botReady || expired)) return 'bot';
  if (!bot && !online && (elapsed >= reconnectGraceMs || expired)) return 'disconnected';
  if (expired) return 'timeout';
}
