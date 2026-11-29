ALTER TABLE rooms ADD COLUMN number text NOT NULL
  DEFAULT upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 16))
  UNIQUE CHECK (number ~ '^[A-Z0-9]{16}$');

CREATE TABLE room_invite_codes (
  room_id uuid NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  digest text NOT NULL,
  PRIMARY KEY (room_id, digest)
);
