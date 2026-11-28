CREATE TABLE principals (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('guest', 'account')),
  role text NOT NULL DEFAULT 'player' CHECK (role IN ('player', 'admin')),
  display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 32),
  email text UNIQUE CHECK (email = lower(email)),
  password_hash text,
  verified_at timestamptz,
  results_public boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (kind = 'guest' AND role = 'player' AND email IS NULL AND password_hash IS NULL AND verified_at IS NULL)
    OR (kind = 'account' AND email IS NOT NULL AND password_hash IS NOT NULL AND verified_at IS NOT NULL)
  )
);

CREATE TABLE sessions (
  token_digest text PRIMARY KEY,
  principal_id uuid NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_by_principal ON sessions (principal_id);

CREATE TABLE registrations (
  token_digest text PRIMARY KEY,
  guest_id uuid REFERENCES principals(id) ON DELETE CASCADE,
  email text NOT NULL CHECK (email = lower(email)),
  display_name text NOT NULL,
  password_hash text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX registrations_by_email ON registrations (email);

CREATE TABLE email_tokens (
  token_digest text PRIMARY KEY,
  principal_id uuid NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX email_tokens_by_principal ON email_tokens (principal_id);

CREATE TABLE settings (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  guest_can_create boolean NOT NULL DEFAULT true,
  guest_can_join boolean NOT NULL DEFAULT true,
  guest_session_hours integer NOT NULL DEFAULT 168 CHECK (guest_session_hours BETWEEN 1 AND 720),
  account_session_days integer NOT NULL DEFAULT 30 CHECK (account_session_days BETWEEN 1 AND 90),
  smtp jsonb NOT NULL DEFAULT '{"enabled":false,"host":"","port":587,"tls":"starttls","username":"","sender":""}',
  smtp_secret text
);
INSERT INTO settings DEFAULT VALUES;

CREATE TABLE match_results (
  match_id uuid PRIMARY KEY,
  game_id text NOT NULL,
  game_name text NOT NULL,
  finished_at timestamptz NOT NULL
);
CREATE TABLE result_players (
  match_id uuid NOT NULL REFERENCES match_results(match_id) ON DELETE CASCADE,
  principal_id uuid NOT NULL REFERENCES principals(id),
  outcome text NOT NULL CHECK (outcome IN ('win', 'loss', 'draw', 'completed')),
  PRIMARY KEY (match_id, principal_id)
);
CREATE INDEX result_players_by_principal ON result_players (principal_id, match_id);
