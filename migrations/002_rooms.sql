CREATE TABLE game_settings (
  game_id text PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT false,
  disabled_generation integer NOT NULL DEFAULT 0 CHECK (disabled_generation >= 0)
);

CREATE TABLE rooms (
  id uuid PRIMARY KEY,
  game_id text NOT NULL REFERENCES game_settings(game_id),
  game_version text NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 32),
  visibility text NOT NULL CHECK (visibility IN ('public', 'private')),
  capacity integer NOT NULL CHECK (capacity > 0),
  host_id uuid REFERENCES principals(id),
  invitation_digest text UNIQUE,
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'started', 'closed')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'closed') = (host_id IS NULL))
);
CREATE INDEX rooms_public_waiting ON rooms (game_id, created_at, id)
  WHERE visibility = 'public' AND status = 'waiting';

CREATE TABLE room_members (
  room_id uuid NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  principal_id uuid NOT NULL REFERENCES principals(id),
  seat integer NOT NULL CHECK (seat > 0),
  ready boolean NOT NULL DEFAULT false,
  PRIMARY KEY (room_id, principal_id),
  UNIQUE (room_id, seat)
);
