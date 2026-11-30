ALTER TABLE matches ADD COLUMN close_after_finish boolean NOT NULL DEFAULT false;
ALTER TABLE room_members ADD COLUMN exited_match boolean NOT NULL DEFAULT false;
