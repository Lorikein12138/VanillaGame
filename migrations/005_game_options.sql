ALTER TABLE rooms
  ADD COLUMN game_options jsonb CHECK (jsonb_typeof(game_options) = 'object'),
  ADD COLUMN rules_revision integer NOT NULL DEFAULT 1 CHECK (rules_revision > 0);
