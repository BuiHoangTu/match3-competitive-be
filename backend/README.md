# Match-3 backend

Node.js + Socket.IO server for the Match-3 competitive game. See [../CLAUDE.md](../CLAUDE.md) for the full architecture overview.

## Commands

```bash
npm run dev     # ts-node src/server.ts  →  port 3001
npm test        # Vitest unit + integration tests
npm run build   # tsc → dist/
```

## Network-latency test harness (T-v0.5-11)

`src/__tests__/latency-harness.ts` spins up an in-process `createMatch3Server()` on an ephemeral port, connects two Node socket.io-client instances, and wraps their `emit` / `on` with a configurable half-delay to simulate RTT. It scripts 50 alternating match-producing swaps and returns:

- both clients' final board grids (so determinism can be asserted),
- per-move observed roundtrip timings in ms.

### Run it programmatically

```ts
import { runLatencyHarness } from "./src/__tests__/latency-harness";

const result = await runLatencyHarness({
  rttMs: 300,      // or env: SIM_RTT_MS=300
  moveCount: 50,   // optional, default 50
});
```

### Run it as a script

```bash
SIM_RTT_MS=300 npx ts-node src/__tests__/latency-harness.ts
```

Supported RTT knob values: **0 / 100 / 300 / 500** ms (any non-negative number works; the harness applies half per direction). The harness logs per-move RTT to stdout.

### The Vitest acceptance tests

`src/__tests__/latency-harness.test.ts` exercises the harness at 300 ms (50 moves) and at 100 ms (3 moves, sanity check). Run them in isolation:

```bash
npx vitest run src/__tests__/latency-harness.test.ts
```

## No-desync assertion (T-v0.5-12)

`src/__tests__/no-desync.test.ts` runs the harness at 300 ms RTT and asserts both clients end on a cell-identical board state, 100× in a tight loop.

```bash
npx vitest run src/__tests__/no-desync.test.ts
```

## Reconnect-to-resume assertion (T-v0.5-15)

`src/__tests__/rejoin-latency.test.ts` disconnects a client mid-match, reconnects it, and asserts the local engine finishes replaying the move log within 2 s of `connect`.

```bash
npx vitest run src/__tests__/rejoin-latency.test.ts
```

## Structured lifecycle logs

`src/logger.ts` emits one JSON line per lifecycle event (`match_created`, `player_joined`, `move_submitted`, `move_rejected`, `disconnect`, `rejoin`, `match_ended`). Every line carries an ISO `ts` and the relevant `matchId` / `playerId`.

## Idle-match timeout

Rooms with no valid moves for `IDLE_MATCH_TIMEOUT_MS` (30 min) are swept by `IdleSweeper` at `IDLE_SWEEP_INTERVAL_MS` (1 min). Swept rooms emit `game_over` with no `loserTimeUp` field — per FR-7(b) that represents a DRAW.

## Persistence layer

Database code lives in `backend/src/persistence/`:

- `UserStore.ts` — upsert and delete user profiles (AR-5, AR-6).
- `MatchHistoryStore.ts` — insert and query match history; includes a `BufferedMatchHistoryStore` wrapper for DB-outage resilience (T-v0.6-E09).
- `AccountDeletion.ts` — GDPR deletion transaction (T-v0.6-F01..F04).
- `PersistenceAdapter.ts` — injectable interface; `NullPersistenceAdapter` is used in tests that don't have Postgres.

Run migrations with:

```bash
npm run migrate:up   # applies all pending migrations, including Google OIDC
npm run migrate:down # rolls back one migration
```

## Google login and account linking

Google authentication is enabled only when `DATABASE_URL` and all of the
following are configured:

- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`
- `GOOGLE_REDIRECT_URI` — register the exact backend callback URL
  (`https://<backend>/auth/google/callback`) in Google Cloud Console.
- `GOOGLE_OAUTH_SUCCESS_URL` — exact frontend callback URL ending in
  `/auth/google/callback`, with no query string or fragment.

The backend uses the OpenID Connect authorization-code flow with only the
`openid email profile` scopes, PKCE, state, and nonce. It verifies Google's
signature, issuer, audience, expiry, nonce, and verified email. Google access
tokens are not used or persisted. Missing configuration disables these
endpoints with `503 { "code": "GOOGLE_AUTH_UNAVAILABLE" }`.

### API contract

- `GET /auth/google/start?intent=login` begins a full-page login redirect to
  Google. The backend sets a short-lived HttpOnly, SameSite=Lax state cookie
  and checks it at the top-level callback.
- `POST /auth/google/start` with `Authorization: Bearer <sessionToken>` and
  `{ "intent": "link" }` starts explicit account linking. It returns
  `{ "authorizationUrl": "...", "state": "..." }`; the frontend stores the
  state in tab-scoped storage before navigating to the URL.
- `GET /auth/google/callback` is the configured backend OIDC redirect URI.
  Success redirects only to `GOOGLE_OAUTH_SUCCESS_URL` with a short-lived,
  single-use opaque `code` and the correlated `state`. Cancellation and
  provider/validation errors use the allowlisted `error=google_auth_failed`;
  an existing local account requires `error=google_link_required`; explicit
  linking conflicts use `error=google_link_conflict`. These redirects include
  state only after server-side state validation/consumption. Invalid state
  returns a generic HTML error page without echoing request-controlled URLs.
- `POST /auth/google/exchange` with `{ "code": "..." }` consumes the code once.
  Login returns `{ "sessionToken", "userId", "expiresAt" }`. Link redemption
  also requires the exact same bearer session token used to start linking and
  returns `{ "linked": true, "userId" }`.

Exchange errors are JSON: `400 INVALID_OR_EXPIRED_CODE`; `401
AUTH_MISSING_TOKEN` or `AUTH_INVALID_TOKEN` for link redemption; `403
LINK_SESSION_MISMATCH` when the caller is not the initiating session; `409
GOOGLE_LINK_CONFLICT` if account/identity constraints changed between callback
and redemption; and `503 GOOGLE_AUTH_UNAVAILABLE`. Common account-link outcomes
are callback query values, not exchange JSON responses.

For explicit linking, the backend callback only validates the signed-in
account/email match and stores a short-lived pending exchange code. It does not
link or mutate the account. The Flutter callback validates the echoed state in
tab storage before calling exchange; only the authenticated exchange atomically
rechecks the same session and constraints, links the identity, and consumes the
code. This prevents an attacker-initiated link flow completed in another
browser tab from changing an account before frontend state validation.
Callback redirects, callback error pages, and OAuth start/exchange responses set
`Cache-Control: no-store` and `Referrer-Policy: no-referrer`.

Postgres migration `007_google_oidc.sql` stores stable Google `sub` to `user_id`
relationships and hashed, expiring OAuth state and exchange codes. User emails
are case-insensitively unique; optional local-account emails remain unverified.
Ambiguous duplicate legacy local emails are left in the local-account records
for conflict detection rather than assigned to a user row. Login never links by
email: a matching local email produces `google_link_required`, requiring local
sign-in followed by explicit linking.

## GDPR account deletion — retention policy (T-v0.6-F07)

**Chosen policy: immediate hard-delete (no grace period).**

When `POST /account/delete` is called:
1. All `match_history` rows where the user appears as `p1_user_id` or `p2_user_id` are anonymised: the column is replaced with `TOMBSTONE_<8-hex-chars>` (a SHA-256 prefix of the userId, irreversible).
2. The `users` row is hard-deleted (`DELETE FROM users WHERE user_id = $1`).

Both steps run inside a single Postgres transaction — all-or-nothing.

**What survives deletion:** Aggregate match statistics remain in `match_history` (outcome, scores, duration) but carry an opaque tombstone in place of the userId. This is permissible under GDPR legitimate interest (game integrity and anti-cheat audit trail). No PII survives.

**Why no 30-day soft-delete:** The open value in `requirement.md` was not pinned to a grace period; immediate hard-delete was chosen as the simpler, safer option. Migration `003_users_deleted_at.sql` is explicitly NOT created — the `deleted_at` column that exists in `001_users.sql` is retained for a future soft-delete if policy changes. To flip to soft-delete: write migration 003 to enforce the column, update `AccountDeletion.ts` to `SET deleted_at = NOW()` instead of `DELETE`, and add a nightly cron that hard-deletes rows where `deleted_at < NOW() - INTERVAL '30 days'`.
