-- Migration 005: compact accepted-action log for completed matches.
--
-- Format is a comma-separated text log:
--   <ms_since_previous_action>:<action>,...
--
-- Normal moves use chess-like board coordinates:
--   1200:a8b8
--
-- Skills use skill id plus an optional coordinate parameter:
--   900:cat_pounce(a3)
--
-- Forfeit uses the compact token requested by the client contract:
--   400:forfet

-- Up Migration

ALTER TABLE match_history
  ADD COLUMN IF NOT EXISTS move_log TEXT NOT NULL DEFAULT '';

-- Down Migration

ALTER TABLE match_history
  DROP COLUMN IF EXISTS move_log;
