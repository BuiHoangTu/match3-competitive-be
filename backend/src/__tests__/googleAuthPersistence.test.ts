import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { PgGoogleAuthStore } from "../persistence/GoogleAuthStore";
import {
  DuplicateEmailError,
  PgLocalAccountStore,
} from "../persistence/LocalAccountStore";

const DB_URL = process.env.DATABASE_URL;
const hasDb = Boolean(DB_URL);
const suffix = randomUUID();
const cleanupUserIds: string[] = [];
let pool: Pool;
let store: PgGoogleAuthStore;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: DB_URL });
  store = new PgGoogleAuthStore(pool);
});

afterAll(async () => {
  if (!hasDb) return;
  if (cleanupUserIds.length > 0) {
    await pool.query(
      `DELETE FROM users WHERE user_id = ANY($1::text[])`,
      [cleanupUserIds]
    );
  }
  await pool.end();
});

describe.skipIf(!hasDb)("Google auth persistence — real Postgres", () => {
  it("enforces case-insensitive user email uniqueness for optional local emails", async () => {
    const localStore = new PgLocalAccountStore(pool);
    const email = `local-email-${suffix}@example.test`;
    const first = await localStore.register({
      username: `local-first-${suffix}`,
      email,
      password: "secret123",
    });
    cleanupUserIds.push(first.userId);
    expect(first.email).toBe(email);

    await expect(
      localStore.register({
        username: `local-second-${suffix}`,
        email: email.toUpperCase(),
        password: "secret123",
      })
    ).rejects.toBeInstanceOf(DuplicateEmailError);
    const rolledBackUser = await pool.query(
      `SELECT 1 FROM users WHERE display_name = $1`,
      [`local-second-${suffix}`]
    );
    expect(rolledBackUser.rows).toHaveLength(0);
  });

  it("creates a new verified login identity and consumes its app code once", async () => {
    const email = `google-login-${suffix}@example.test`;
    const result = await store.completeAuthorization({
      profile: {
        sub: `google-login-sub-${suffix}`,
        email,
        name: "Google User",
        picture: "",
      },
      intent: "login",
      userId: null,
      sessionTokenHash: null,
      exchangeCodeHash: `login-code-${suffix}`,
      exchangeCodeExpiresAt: new Date(Date.now() + 60_000),
    });
    expect(result.status).toBe("ok");
    if (result.status !== "ok") throw new Error("Expected a new Google user");
    cleanupUserIds.push(result.userId);

    const user = await pool.query<{
      email: string;
      email_verified: boolean;
    }>(
      `SELECT email, email_verified FROM users WHERE user_id = $1`,
      [result.userId]
    );
    expect(user.rows[0]).toEqual({ email, email_verified: true });

    await expect(
      store.consumeExchangeCode({
        codeHash: `login-code-${suffix}`,
        intent: "login",
        userId: result.userId,
        sessionTokenHash: null,
      })
    ).resolves.toBe("consumed");
    await expect(
      store.consumeExchangeCode({
        codeHash: `login-code-${suffix}`,
        intent: "login",
        userId: result.userId,
        sessionTokenHash: null,
      })
    ).resolves.toBe("invalid");
  });

  it("defers link persistence until the exact initiating session redeems the code", async () => {
    const userId = `google-link-user-${suffix}`;
    const email = `google-link-${suffix}@example.test`;
    const sub = `google-link-sub-${suffix}`;
    cleanupUserIds.push(userId);
    await pool.query(
      `INSERT INTO users (user_id, display_name, provider, email, email_verified)
       VALUES ($1, 'local-user', 'local', $2, FALSE)`,
      [userId, email]
    );
    await pool.query(
      `INSERT INTO local_accounts
         (user_id, username, email, password_hash, salt)
       VALUES ($1, $2, $3, $4, $5)`,
      [userId, `google-link-${suffix}`, email, Buffer.from("hash"), Buffer.from("salt")]
    );

    const result = await store.completeAuthorization({
      profile: { sub, email, name: "Google User", picture: "" },
      intent: "link",
      userId,
      sessionTokenHash: "initiating-session-hash",
      exchangeCodeHash: `link-code-${suffix}`,
      exchangeCodeExpiresAt: new Date(Date.now() + 60_000),
    });
    expect(result).toEqual({ status: "ok", userId });
    const beforeExchange = await pool.query(
      `SELECT 1 FROM google_identities WHERE google_sub = $1`,
      [sub]
    );
    expect(beforeExchange.rows).toHaveLength(0);

    await expect(
      store.consumeExchangeCode({
        codeHash: `link-code-${suffix}`,
        intent: "link",
        userId,
        sessionTokenHash: "different-session-hash",
      })
    ).resolves.toBe("session_mismatch");
    const stillUnlinked = await pool.query(
      `SELECT 1 FROM google_identities WHERE google_sub = $1`,
      [sub]
    );
    expect(stillUnlinked.rows).toHaveLength(0);

    await expect(
      store.consumeExchangeCode({
        codeHash: `link-code-${suffix}`,
        intent: "link",
        userId,
        sessionTokenHash: "initiating-session-hash",
      })
    ).resolves.toBe("consumed");
    const linked = await pool.query<{ user_id: string }>(
      `SELECT user_id FROM google_identities WHERE google_sub = $1`,
      [sub]
    );
    expect(linked.rows).toEqual([{ user_id: userId }]);
    const updatedUser = await pool.query<{ email_verified: boolean }>(
      `SELECT email_verified FROM users WHERE user_id = $1`,
      [userId]
    );
    expect(updatedUser.rows[0]?.email_verified).toBe(true);
  });
});
