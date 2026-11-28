CREATE TABLE matches (
  id uuid PRIMARY KEY,
  room_id uuid NOT NULL UNIQUE REFERENCES rooms(id) ON DELETE CASCADE,
  host_id uuid NOT NULL REFERENCES principals(id),
  state jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  seat_results jsonb,
  CHECK (finished_at IS NULL OR finished_at >= created_at),
  CHECK ((finished_at IS NULL) = (seat_results IS NULL)),
  CHECK (seat_results IS NULL OR jsonb_typeof(seat_results) = 'object')
);

CREATE TABLE match_commands (
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  principal_id uuid NOT NULL REFERENCES principals(id),
  command_id uuid NOT NULL,
  expected_revision integer NOT NULL CHECK (expected_revision > 0),
  move jsonb NOT NULL,
  PRIMARY KEY (match_id, principal_id, command_id)
);
