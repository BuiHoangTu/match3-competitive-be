-- Migration 007: out-of-game wallet and reward ledger
-- Tracks soft currency and idempotent reward grants. Rows are non-PII game
-- state and are deleted automatically when the parent user is hard-deleted.

-- Up Migration

CREATE TABLE IF NOT EXISTS user_wallet (
  user_id    TEXT        PRIMARY KEY
                          REFERENCES users(user_id) ON DELETE CASCADE,
  coins      INTEGER     NOT NULL DEFAULT 0
                          CHECK (coins >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS user_reward_ledger (
  id              BIGSERIAL   PRIMARY KEY,
  user_id          TEXT        NOT NULL
                              REFERENCES users(user_id) ON DELETE CASCADE,
  idempotency_key  TEXT        NOT NULL UNIQUE,
  source           TEXT        NOT NULL,
  xp_delta         INTEGER     NOT NULL DEFAULT 0
                              CHECK (xp_delta >= 0),
  coins_delta      INTEGER     NOT NULL DEFAULT 0
                              CHECK (coins_delta >= 0),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_user_reward_ledger_user_created
  ON user_reward_ledger (user_id, created_at DESC);

-- Down Migration

DROP TABLE IF EXISTS user_reward_ledger;
DROP TABLE IF EXISTS user_wallet;
