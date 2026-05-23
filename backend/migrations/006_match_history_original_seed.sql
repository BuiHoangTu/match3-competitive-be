-- Migration 006: immutable replay seed for completed matches.
--
-- original_seed stores the board seed that created the initial authoritative
-- board. Together with move_log, this is enough to replay/debug a match.

-- Up Migration

ALTER TABLE match_history
  ADD COLUMN IF NOT EXISTS original_seed INTEGER;

-- Down Migration

ALTER TABLE match_history
  DROP COLUMN IF EXISTS original_seed;
