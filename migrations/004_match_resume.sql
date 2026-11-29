ALTER TABLE settings
  ADD COLUMN paused_match_hours integer NOT NULL DEFAULT 168 CHECK (paused_match_hours BETWEEN 1 AND 720);

ALTER TABLE matches
  ADD COLUMN phase text NOT NULL DEFAULT 'active' CHECK (phase IN ('active', 'paused', 'reopening')),
  ADD COLUMN pause_epoch integer NOT NULL DEFAULT 0 CHECK (pause_epoch >= 0),
  ADD COLUMN pause_expires_at timestamptz,
  ADD COLUMN resume_invite_revision integer CHECK (resume_invite_revision > 0),
  ADD CHECK ((phase = 'active') = (pause_expires_at IS NULL)),
  ADD CHECK (phase = 'active' OR (finished_at IS NULL AND pause_epoch > 0)),
  ADD CHECK (resume_invite_revision IS NULL OR (pause_epoch > 0 AND phase <> 'paused' AND finished_at IS NULL));
CREATE INDEX matches_pause_deadline ON matches (pause_expires_at, room_id)
  WHERE pause_expires_at IS NOT NULL;
CREATE INDEX matches_paused_by_host ON matches (host_id, pause_expires_at, room_id)
  WHERE pause_expires_at IS NOT NULL;

ALTER TABLE room_members
  ADD COLUMN returned_epoch integer NOT NULL DEFAULT 0 CHECK (returned_epoch >= 0);

ALTER TABLE match_commands
  ADD COLUMN action text NOT NULL DEFAULT 'move'
  CHECK (action IN ('move', 'pause', 'reopen', 'resume', 'rotate-resume-invite'));
