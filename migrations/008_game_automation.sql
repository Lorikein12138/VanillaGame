ALTER TABLE principals ADD COLUMN bot_room_id uuid REFERENCES rooms(id) ON DELETE CASCADE;
ALTER TABLE principals ADD CONSTRAINT bot_principal_kind
  CHECK (bot_room_id IS NULL OR (kind = 'guest' AND NOT results_public));
CREATE INDEX principals_bot_room ON principals (bot_room_id) WHERE bot_room_id IS NOT NULL;

ALTER TABLE matches
  ADD COLUMN decision_actor_id uuid REFERENCES principals(id),
  ADD COLUMN decision_opened_at timestamptz,
  ADD COLUMN decision_deadline_at timestamptz,
  ADD COLUMN decision_remaining_ms integer CHECK (decision_remaining_ms >= 0);
CREATE INDEX matches_decisions ON matches (decision_deadline_at, room_id)
  WHERE phase = 'active' AND finished_at IS NULL AND decision_deadline_at IS NOT NULL;

CREATE TABLE room_presence (
  room_id uuid NOT NULL,
  principal_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (room_id, principal_id, connection_id),
  FOREIGN KEY (room_id, principal_id) REFERENCES room_members (room_id, principal_id) ON DELETE CASCADE
);
CREATE INDEX room_presence_expiry ON room_presence (expires_at);
