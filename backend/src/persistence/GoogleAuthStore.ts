import { randomUUID } from "crypto";
import type { Pool, PoolClient } from "pg";

export type GoogleAuthIntent = "login" | "link";

export interface OAuthStateRecord {
  nonceHash: string;
  codeVerifier: string;
  intent: GoogleAuthIntent;
  userId: string | null;
  sessionTokenHash: string | null;
  expiresAt: Date;
}

export interface GoogleIdentityProfile {
  sub: string;
  email: string;
  name: string;
  picture: string;
}

export interface ExchangeCodeRecord {
  intent: GoogleAuthIntent;
  userId: string;
}

export type ConsumeExchangeCodeResult =
  | "consumed"
  | "invalid"
  | "session_mismatch"
  | "link_conflict";

export type CompleteAuthorizationResult =
  | { status: "ok"; userId: string }
  | { status: "account_link_required" }
  | { status: "email_mismatch" }
  | { status: "identity_already_linked" };

export interface GoogleAuthStore {
  createOAuthState(stateHash: string, state: OAuthStateRecord): Promise<void>;
  consumeOAuthState(stateHash: string): Promise<OAuthStateRecord | null>;
  completeAuthorization(params: {
    profile: GoogleIdentityProfile;
    intent: GoogleAuthIntent;
    userId: string | null;
    sessionTokenHash: string | null;
    exchangeCodeHash: string;
    exchangeCodeExpiresAt: Date;
  }): Promise<CompleteAuthorizationResult>;
  findExchangeCode(codeHash: string): Promise<ExchangeCodeRecord | null>;
  consumeExchangeCode(params: {
    codeHash: string;
    intent: GoogleAuthIntent;
    userId: string;
    sessionTokenHash: string | null;
  }): Promise<ConsumeExchangeCodeResult>;
}

export class PgGoogleAuthStore implements GoogleAuthStore {
  constructor(private readonly pool: Pool) {}

  async createOAuthState(stateHash: string, state: OAuthStateRecord): Promise<void> {
    await this.pool.query(
      `DELETE FROM google_oauth_states WHERE expires_at <= NOW()`
    );
    await this.pool.query(
      `DELETE FROM google_exchange_codes WHERE expires_at <= NOW()`
    );
    await this.pool.query(
      `INSERT INTO google_oauth_states
         (state_hash, nonce_hash, code_verifier, intent, user_id, session_token_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        stateHash,
        state.nonceHash,
        state.codeVerifier,
        state.intent,
        state.userId,
        state.sessionTokenHash,
        state.expiresAt,
      ]
    );
  }

  async consumeOAuthState(stateHash: string): Promise<OAuthStateRecord | null> {
    const result = await this.pool.query<{
      nonce_hash: string;
      code_verifier: string;
      intent: GoogleAuthIntent;
      user_id: string | null;
      session_token_hash: string | null;
      expires_at: Date;
    }>(
      `DELETE FROM google_oauth_states
        WHERE state_hash = $1 AND expires_at > NOW()
        RETURNING nonce_hash, code_verifier, intent, user_id, session_token_hash, expires_at`,
      [stateHash]
    );
    const row = result.rows[0];
    return row
      ? {
          nonceHash: row.nonce_hash,
          codeVerifier: row.code_verifier,
          intent: row.intent,
          userId: row.user_id,
          sessionTokenHash: row.session_token_hash,
          expiresAt: row.expires_at,
        }
      : null;
  }

  async completeAuthorization(params: {
    profile: GoogleIdentityProfile;
    intent: GoogleAuthIntent;
    userId: string | null;
    sessionTokenHash: string | null;
    exchangeCodeHash: string;
    exchangeCodeExpiresAt: Date;
  }): Promise<CompleteAuthorizationResult> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const email = params.profile.email.trim().toLowerCase();
      await lockKey(client, `google-sub:${params.profile.sub}`);
      await lockKey(client, `account-email:${email}`);

      const linked = await client.query<{ user_id: string }>(
        `SELECT user_id FROM google_identities WHERE google_sub = $1 FOR UPDATE`,
        [params.profile.sub]
      );
      let userId: string;

      if (params.intent === "link") {
        if (!params.userId) {
          await client.query("ROLLBACK");
          return { status: "email_mismatch" };
        }
        const user = await client.query<{ user_id: string }>(
          `SELECT user_id FROM users WHERE user_id = $1 AND deleted_at IS NULL FOR UPDATE`,
          [params.userId]
        );
        if (user.rows.length === 0) {
          await client.query("ROLLBACK");
          return { status: "email_mismatch" };
        }
        const localAccount = await client.query<{ email: string | null }>(
          `SELECT email FROM local_accounts WHERE user_id = $1 FOR UPDATE`,
          [params.userId]
        );
        const storedUser = await client.query<{ email: string | null }>(
          `SELECT email FROM users WHERE user_id = $1`,
          [params.userId]
        );
        const accountEmail =
          localAccount.rows[0]?.email?.trim().toLowerCase() ||
          storedUser.rows[0]?.email?.trim().toLowerCase() ||
          null;
        if (!accountEmail || accountEmail !== email) {
          await client.query("ROLLBACK");
          return { status: "email_mismatch" };
        }
        if (linked.rows.length > 0 && linked.rows[0].user_id !== params.userId) {
          await client.query("ROLLBACK");
          return { status: "identity_already_linked" };
        }
        const accountIdentity = await client.query<{ google_sub: string }>(
          `SELECT google_sub FROM google_identities WHERE user_id = $1 FOR UPDATE`,
          [params.userId]
        );
        if (
          accountIdentity.rows.length > 0 &&
          accountIdentity.rows[0].google_sub !== params.profile.sub
        ) {
          await client.query("ROLLBACK");
          return { status: "identity_already_linked" };
        }
        userId = params.userId;
        const emailOwner = await client.query<{ user_id: string }>(
          `SELECT user_id FROM users WHERE lower(email) = $1 AND user_id <> $2 FOR UPDATE`,
          [email, userId]
        );
        if (emailOwner.rows.length > 0) {
          await client.query("ROLLBACK");
          return { status: "identity_already_linked" };
        }
      } else if (linked.rows.length > 0) {
        userId = linked.rows[0].user_id;
      } else {
        const localMatch = await client.query<{ user_id: string }>(
          `SELECT user_id FROM local_accounts
            WHERE email IS NOT NULL AND lower(trim(email)) = $1
            ORDER BY user_id LIMIT 1 FOR UPDATE`,
          [email]
        );
        const existingEmail = await client.query<{ user_id: string }>(
          `SELECT user_id FROM users WHERE lower(email) = $1 FOR UPDATE`,
          [email]
        );
        if (localMatch.rows.length > 0 || existingEmail.rows.length > 0) {
          await client.query("ROLLBACK");
          return { status: "account_link_required" };
        }
        userId = randomUUID();
        await client.query(
          `INSERT INTO users
             (user_id, display_name, avatar_url, provider, email, email_verified)
           VALUES ($1, $2, $3, 'google.com', $4, TRUE)`,
          [userId, params.profile.name, params.profile.picture, email]
        );
        await client.query(
          `INSERT INTO google_identities (google_sub, user_id)
           VALUES ($1, $2)`,
          [params.profile.sub, userId]
        );
      }

      await client.query(
        `INSERT INTO google_exchange_codes
           (code_hash, intent, user_id, session_token_hash, expires_at,
            google_sub, google_email)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          params.exchangeCodeHash,
          params.intent,
          userId,
          params.sessionTokenHash,
          params.exchangeCodeExpiresAt,
          params.intent === "link" ? params.profile.sub : null,
          params.intent === "link" ? email : null,
        ]
      );
      await client.query("COMMIT");
      return { status: "ok", userId };
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        throw new Error(
          `Google authorization transaction and rollback both failed: ${errorMessage(err)}; ${errorMessage(rollbackError)}`
        );
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async findExchangeCode(codeHash: string): Promise<ExchangeCodeRecord | null> {
    await this.pool.query(
      `DELETE FROM google_exchange_codes WHERE expires_at <= NOW()`
    );
    const result = await this.pool.query<{
      intent: GoogleAuthIntent;
      user_id: string;
    }>(
      `SELECT intent, user_id FROM google_exchange_codes
        WHERE code_hash = $1 AND expires_at > NOW()`,
      [codeHash]
    );
    const row = result.rows[0];
    return row ? { intent: row.intent, userId: row.user_id } : null;
  }

  async consumeExchangeCode(params: {
    codeHash: string;
    intent: GoogleAuthIntent;
    userId: string;
    sessionTokenHash: string | null;
  }): Promise<ConsumeExchangeCodeResult> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query<{
        intent: GoogleAuthIntent;
        user_id: string;
        session_token_hash: string | null;
        google_sub: string | null;
        google_email: string | null;
      }>(
        `SELECT intent, user_id, session_token_hash,
                google_sub, google_email
           FROM google_exchange_codes
          WHERE code_hash = $1 AND expires_at > NOW()
          FOR UPDATE`,
        [params.codeHash]
      );
      const code = result.rows[0];
      if (!code || code.intent !== params.intent || code.user_id !== params.userId) {
        await client.query("ROLLBACK");
        return "invalid";
      }
      if (code.session_token_hash !== params.sessionTokenHash) {
        await client.query("ROLLBACK");
        return "session_mismatch";
      }

      if (code.intent === "link") {
        const conflict = await linkConflict(client, code);
        if (conflict) {
          await client.query(
            `DELETE FROM google_exchange_codes WHERE code_hash = $1`,
            [params.codeHash]
          );
          await client.query("COMMIT");
          return "link_conflict";
        }
        await client.query(
          `UPDATE users
              SET email = $2, email_verified = TRUE, provider = 'google.com'
            WHERE user_id = $1`,
          [code.user_id, code.google_email]
        );
        await client.query(
          `INSERT INTO google_identities (google_sub, user_id)
           VALUES ($1, $2)
           ON CONFLICT (google_sub) DO NOTHING`,
          [code.google_sub, code.user_id]
        );
        const linked = await client.query<{ user_id: string }>(
          `SELECT user_id FROM google_identities WHERE google_sub = $1`,
          [code.google_sub]
        );
        if (linked.rows[0]?.user_id !== code.user_id) {
          await client.query(
            `DELETE FROM google_exchange_codes WHERE code_hash = $1`,
            [params.codeHash]
          );
          await client.query("COMMIT");
          return "link_conflict";
        }
      }

      await client.query(
        `DELETE FROM google_exchange_codes WHERE code_hash = $1`,
        [params.codeHash]
      );
      await client.query("COMMIT");
      return "consumed";
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        throw new Error(
          `Google exchange transaction and rollback both failed: ${errorMessage(err)}; ${errorMessage(rollbackError)}`
        );
      }
      throw err;
    } finally {
      client.release();
    }
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function lockKey(client: PoolClient, key: string): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [key]);
}

async function linkConflict(
  client: PoolClient,
  code: {
    user_id: string;
    google_sub: string | null;
    google_email: string | null;
  }
): Promise<boolean> {
  const email = code.google_email?.trim().toLowerCase();
  if (!code.google_sub || !email) return true;
  await lockKey(client, `google-sub:${code.google_sub}`);
  await lockKey(client, `account-email:${email}`);
  const user = await client.query<{ user_id: string }>(
    `SELECT user_id FROM users WHERE user_id = $1 AND deleted_at IS NULL FOR UPDATE`,
    [code.user_id]
  );
  if (user.rows.length === 0) return true;
  const localAccount = await client.query<{ email: string | null }>(
    `SELECT email FROM local_accounts WHERE user_id = $1 FOR UPDATE`,
    [code.user_id]
  );
  const storedUser = await client.query<{ email: string | null }>(
    `SELECT email FROM users WHERE user_id = $1`,
    [code.user_id]
  );
  const accountEmail =
    localAccount.rows[0]?.email?.trim().toLowerCase() ||
    storedUser.rows[0]?.email?.trim().toLowerCase() ||
    null;
  if (!accountEmail || accountEmail !== email) return true;

  const linked = await client.query<{ user_id: string }>(
    `SELECT user_id FROM google_identities WHERE google_sub = $1 FOR UPDATE`,
    [code.google_sub]
  );
  if (linked.rows.length > 0 && linked.rows[0].user_id !== code.user_id) {
    return true;
  }
  const accountIdentity = await client.query<{ google_sub: string }>(
    `SELECT google_sub FROM google_identities WHERE user_id = $1 FOR UPDATE`,
    [code.user_id]
  );
  if (
    accountIdentity.rows.length > 0 &&
    accountIdentity.rows[0].google_sub !== code.google_sub
  ) {
    return true;
  }
  const emailOwner = await client.query<{ user_id: string }>(
    `SELECT user_id FROM users WHERE lower(email) = $1 AND user_id <> $2 FOR UPDATE`,
    [email, code.user_id]
  );
  return emailOwner.rows.length > 0;
}

interface MemoryState extends OAuthStateRecord {
  stateHash: string;
}

interface MemoryExchange extends ExchangeCodeRecord {
  codeHash: string;
  sessionTokenHash: string | null;
  expiresAt: Date;
  profile?: Pick<GoogleIdentityProfile, "sub" | "email">;
}

export class InMemoryGoogleAuthStore implements GoogleAuthStore {
  readonly users = new Map<
    string,
    { email: string | null; emailVerified: boolean; name: string; picture: string }
  >();
  readonly localAccounts = new Map<string, string | null>();
  readonly identities = new Map<string, string>();
  private readonly states = new Map<string, MemoryState>();
  private readonly exchanges = new Map<string, MemoryExchange>();

  async createOAuthState(stateHash: string, state: OAuthStateRecord): Promise<void> {
    this.states.set(stateHash, { ...state, stateHash });
  }

  async consumeOAuthState(stateHash: string): Promise<OAuthStateRecord | null> {
    const state = this.states.get(stateHash);
    this.states.delete(stateHash);
    if (!state || state.expiresAt.getTime() <= Date.now()) return null;
    const { stateHash: _, ...record } = state;
    return record;
  }

  async completeAuthorization(params: {
    profile: GoogleIdentityProfile;
    intent: GoogleAuthIntent;
    userId: string | null;
    sessionTokenHash: string | null;
    exchangeCodeHash: string;
    exchangeCodeExpiresAt: Date;
  }): Promise<CompleteAuthorizationResult> {
    const email = params.profile.email.trim().toLowerCase();
    let userId = this.identities.get(params.profile.sub);

    if (params.intent === "link") {
      if (!params.userId) return { status: "email_mismatch" };
      const currentEmail =
        this.localAccounts.get(params.userId)?.trim().toLowerCase() ||
        this.users.get(params.userId)?.email?.trim().toLowerCase() ||
        null;
      if (!currentEmail || currentEmail !== email) {
        return { status: "email_mismatch" };
      }
      if (userId && userId !== params.userId) {
        return { status: "identity_already_linked" };
      }
      const existingSub = [...this.identities].find(
        ([, linkedUserId]) => linkedUserId === params.userId
      )?.[0];
      if (existingSub && existingSub !== params.profile.sub) {
        return { status: "identity_already_linked" };
      }
      userId = params.userId;
      const emailOwner = [...this.users].find(
        ([otherUserId, user]) =>
          otherUserId !== userId && user.email?.toLowerCase() === email
      );
      if (emailOwner) return { status: "identity_already_linked" };
      if (!this.users.has(userId)) return { status: "email_mismatch" };
    } else if (!userId) {
      const hasLocalMatch = [...this.localAccounts.values()].some(
        (localEmail) => localEmail?.trim().toLowerCase() === email
      );
      const hasUserEmail = [...this.users.values()].some(
        (user) => user.email?.toLowerCase() === email
      );
      if (hasLocalMatch || hasUserEmail) {
        return { status: "account_link_required" };
      }
      userId = randomUUID();
      this.users.set(userId, {
        email,
        emailVerified: true,
        name: params.profile.name,
        picture: params.profile.picture,
      });
      this.identities.set(params.profile.sub, userId);
    }

    this.exchanges.set(params.exchangeCodeHash, {
      codeHash: params.exchangeCodeHash,
      intent: params.intent,
      userId: userId!,
      sessionTokenHash: params.sessionTokenHash,
      expiresAt: params.exchangeCodeExpiresAt,
      ...(params.intent === "link"
        ? {
            profile: {
              sub: params.profile.sub,
              email: params.profile.email,
            },
          }
        : {}),
    });
    return { status: "ok", userId: userId! };
  }

  async findExchangeCode(codeHash: string): Promise<ExchangeCodeRecord | null> {
    const code = this.exchanges.get(codeHash);
    if (!code || code.expiresAt.getTime() <= Date.now()) return null;
    return { intent: code.intent, userId: code.userId };
  }

  async consumeExchangeCode(params: {
    codeHash: string;
    intent: GoogleAuthIntent;
    userId: string;
    sessionTokenHash: string | null;
  }): Promise<ConsumeExchangeCodeResult> {
    const code = this.exchanges.get(params.codeHash);
    if (
      !code ||
      code.expiresAt.getTime() <= Date.now() ||
      code.intent !== params.intent ||
      code.userId !== params.userId
    ) {
      return "invalid";
    }
    if (code.sessionTokenHash !== params.sessionTokenHash) return "session_mismatch";
    if (code.intent === "link") {
      const profile = code.profile;
      const email = profile?.email.trim().toLowerCase();
      const accountEmail =
        this.localAccounts.get(code.userId)?.trim().toLowerCase() ||
        this.users.get(code.userId)?.email?.trim().toLowerCase() ||
        null;
      const emailOwner = [...this.users].find(
        ([otherUserId, user]) =>
          otherUserId !== code.userId && user.email?.toLowerCase() === email
      );
      const linkedUserId = profile ? this.identities.get(profile.sub) : undefined;
      const otherIdentity = [...this.identities].find(
        ([, linkedId]) => linkedId === code.userId
      )?.[0];
      if (
        !profile ||
        !email ||
        accountEmail !== email ||
        emailOwner ||
        (linkedUserId && linkedUserId !== code.userId) ||
        (otherIdentity && otherIdentity !== profile.sub)
      ) {
        this.exchanges.delete(params.codeHash);
        return "link_conflict";
      }
      this.users.set(code.userId, {
        email,
        emailVerified: true,
        name: this.users.get(code.userId)?.name ?? "",
        picture: this.users.get(code.userId)?.picture ?? "",
      });
      this.identities.set(profile.sub, code.userId);
    }
    this.exchanges.delete(params.codeHash);
    return "consumed";
  }
}
