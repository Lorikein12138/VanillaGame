ALTER TABLE rooms ADD COLUMN waiting_idle_deadline_at timestamptz;

UPDATE rooms r SET waiting_idle_deadline_at = GREATEST(r.created_at, (
  SELECT max(lease.expires_at) FROM room_presence lease
  JOIN principals p ON p.id = lease.principal_id AND p.bot_room_id IS NULL
  WHERE lease.room_id = r.id
)) + interval '5 minutes';

ALTER TABLE rooms ALTER COLUMN waiting_idle_deadline_at SET DEFAULT (clock_timestamp() + interval '5 minutes'),
  ALTER COLUMN waiting_idle_deadline_at SET NOT NULL;

CREATE INDEX rooms_waiting_idle_deadline ON rooms (waiting_idle_deadline_at, id) WHERE status = 'waiting';
