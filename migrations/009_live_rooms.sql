ALTER TABLE room_members ADD COLUMN pending_return boolean NOT NULL DEFAULT false,
  ADD COLUMN presence_generation integer NOT NULL DEFAULT 0;
ALTER TABLE matches ADD COLUMN cancelled_at timestamptz,
  ADD COLUMN bot_execute_at timestamptz,
  ADD CHECK (cancelled_at IS NULL OR finished_at IS NULL);

UPDATE rooms r SET status = 'closed', host_id = NULL, invitation_digest = NULL, revision = revision + 1
FROM matches m WHERE m.room_id = r.id AND m.phase <> 'active';
DELETE FROM room_presence p USING matches m WHERE m.room_id = p.room_id AND m.phase <> 'active';
UPDATE matches SET decision_actor_id = NULL, decision_opened_at = NULL, decision_deadline_at = NULL
WHERE phase <> 'active';

UPDATE room_members rm SET pending_return = true, ready = false
FROM matches m JOIN rooms r ON r.id = m.room_id
WHERE rm.room_id = r.id AND r.status = 'started' AND m.finished_at IS NOT NULL
  AND m.seat_results ? rm.principal_id::text
  AND NOT EXISTS (SELECT 1 FROM principals p WHERE p.id = rm.principal_id AND p.bot_room_id IS NOT NULL);

UPDATE match_results SET game_name = '再探一步' WHERE game_id = 'risk-300';

UPDATE matches m SET bot_execute_at = clock_timestamp() + (1 + 2 * random()) * interval '1 second'
FROM principals p WHERE p.id = m.decision_actor_id AND p.bot_room_id IS NOT NULL
  AND m.finished_at IS NULL AND m.cancelled_at IS NULL AND m.decision_deadline_at IS NOT NULL;

ALTER TABLE matches DROP COLUMN phase, DROP COLUMN pause_epoch, DROP COLUMN pause_expires_at,
  DROP COLUMN resume_invite_revision, DROP COLUMN decision_remaining_ms;
ALTER TABLE room_members DROP COLUMN returned_epoch;
ALTER TABLE settings DROP COLUMN paused_match_hours;
DELETE FROM match_commands WHERE action <> 'move';
ALTER TABLE match_commands DROP COLUMN action;

CREATE INDEX matches_decisions ON matches (decision_deadline_at, room_id)
  WHERE finished_at IS NULL AND cancelled_at IS NULL AND decision_deadline_at IS NOT NULL;
