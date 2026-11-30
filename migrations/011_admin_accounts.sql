CREATE TABLE admin_accounts (
  id uuid PRIMARY KEY,
  email text NOT NULL UNIQUE CHECK (email = lower(email)),
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE admin_sessions (
  token_digest text PRIMARY KEY,
  admin_id uuid NOT NULL REFERENCES admin_accounts(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX admin_sessions_by_admin ON admin_sessions (admin_id);

INSERT INTO admin_accounts (id, email, password_hash, created_at)
SELECT id, email, password_hash, created_at FROM principals WHERE role = 'admin';

DELETE FROM sessions s USING admin_accounts a WHERE s.principal_id = a.id;
DELETE FROM email_tokens t USING admin_accounts a WHERE t.principal_id = a.id;

UPDATE principals SET kind = 'guest', role = 'player', email = NULL, password_hash = NULL, verified_at = NULL
WHERE role = 'admin';

ALTER TABLE principals DROP COLUMN role;
ALTER TABLE principals ADD CONSTRAINT principal_credentials_check CHECK (
  (kind = 'guest' AND email IS NULL AND password_hash IS NULL AND verified_at IS NULL)
  OR (kind = 'account' AND email IS NOT NULL AND password_hash IS NOT NULL AND verified_at IS NOT NULL)
);
