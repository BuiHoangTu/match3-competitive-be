-- Migration 007: Google OIDC identities, OAuth state, and one-time app codes
--
-- Up Migration

-- User emails are optional and unique case-insensitively. Local emails are
-- unverified; only Google OIDC can mark an email verified.
ALTER TABLE users
  ADD COLUMN email TEXT,
  ADD COLUMN email_verified BOOLEAN NOT NULL DEFAULT FALSE,
  ADD CONSTRAINT users_email_verified_check
    CHECK (NOT email_verified OR email IS NOT NULL);

CREATE UNIQUE INDEX users_email_unique
  ON users (lower(email))
  WHERE email IS NOT NULL;

-- Ensure all local accounts have a stable app-user row before adding the FK.
INSERT INTO users (user_id, display_name, provider)
SELECT user_id, username, 'local'
  FROM local_accounts
ON CONFLICT (user_id) DO NOTHING;

-- Preserve unambiguous legacy local emails. Duplicate legacy emails remain in
-- local_accounts for safe conflict detection but are not assigned to users.
WITH unique_local_emails AS (
  SELECT MIN(user_id) AS user_id, MIN(TRIM(email)) AS email
    FROM local_accounts
   WHERE email IS NOT NULL AND TRIM(email) <> ''
   GROUP BY LOWER(TRIM(email))
  HAVING COUNT(*) = 1
)
UPDATE users AS u
   SET email = legacy.email
  FROM unique_local_emails AS legacy
 WHERE u.user_id = legacy.user_id AND u.email IS NULL;

ALTER TABLE local_accounts
  ADD CONSTRAINT local_accounts_user_id_users_fk
    FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE;

CREATE TABLE google_identities (
  google_sub  TEXT        PRIMARY KEY,
  user_id     TEXT        NOT NULL UNIQUE
                          REFERENCES users(user_id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE google_oauth_states (
  state_hash         TEXT        PRIMARY KEY,
  nonce_hash         TEXT        NOT NULL,
  code_verifier      TEXT        NOT NULL,
  intent             TEXT        NOT NULL CHECK (intent IN ('login', 'link')),
  user_id            TEXT        REFERENCES users(user_id) ON DELETE CASCADE,
  session_token_hash TEXT,
  expires_at         TIMESTAMPTZ NOT NULL,
  CHECK (
    (intent = 'login' AND user_id IS NULL AND session_token_hash IS NULL) OR
    (intent = 'link' AND user_id IS NOT NULL AND session_token_hash IS NOT NULL)
  )
);

CREATE INDEX google_oauth_states_expires_at_idx
  ON google_oauth_states (expires_at);

CREATE TABLE google_exchange_codes (
  code_hash          TEXT        PRIMARY KEY,
  intent             TEXT        NOT NULL CHECK (intent IN ('login', 'link')),
  user_id            TEXT        NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  session_token_hash TEXT,
  expires_at         TIMESTAMPTZ NOT NULL,
  google_sub         TEXT,
  google_email       TEXT,
  CHECK (
    (intent = 'login' AND session_token_hash IS NULL) OR
    (intent = 'link' AND session_token_hash IS NOT NULL)
  ),
  CHECK (
    (intent = 'login' AND google_sub IS NULL AND google_email IS NULL) OR
    (intent = 'link' AND google_sub IS NOT NULL AND google_email IS NOT NULL)
  )
);

CREATE INDEX google_exchange_codes_expires_at_idx
  ON google_exchange_codes (expires_at);

-- Down Migration

DROP INDEX IF EXISTS google_exchange_codes_expires_at_idx;
DROP TABLE IF EXISTS google_exchange_codes;
DROP INDEX IF EXISTS google_oauth_states_expires_at_idx;
DROP TABLE IF EXISTS google_oauth_states;
DROP TABLE IF EXISTS google_identities;
ALTER TABLE local_accounts
  DROP CONSTRAINT IF EXISTS local_accounts_user_id_users_fk;
DROP INDEX IF EXISTS users_email_unique;
ALTER TABLE users
  DROP CONSTRAINT IF EXISTS users_email_verified_check,
  DROP COLUMN IF EXISTS email_verified,
  DROP COLUMN IF EXISTS email;
