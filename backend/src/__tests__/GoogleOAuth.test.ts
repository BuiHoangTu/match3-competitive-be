import { createHash } from "crypto";
import type { Pool, PoolClient } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateKeyPair, SignJWT } from "jose";
import {
  createGoogleOidcProvider,
  GoogleOAuthService,
  readGoogleOAuthConfig,
  verifyGoogleIdToken,
  hashSessionToken,
  type GoogleOAuthConfig,
  type GoogleOidcProvider,
  type VerifiedGoogleProfile,
} from "../GoogleOAuth";
import {
  InMemoryGoogleAuthStore,
  PgGoogleAuthStore,
  type GoogleIdentityProfile,
} from "../persistence/GoogleAuthStore";

const config: GoogleOAuthConfig = {
  clientId: "test-client.apps.googleusercontent.com",
  clientSecret: "test-secret",
  redirectUri: "https://api.example.test/auth/google/callback",
  successUrl: "https://game.example.test/auth/google/callback",
};

function makeService(
  store = new InMemoryGoogleAuthStore(),
  profile: GoogleIdentityProfile = {
    sub: "google-subject-1",
    email: "alice@example.com",
    name: "Alice",
    picture: "https://images.example.test/alice.png",
  }
): {
  service: GoogleOAuthService;
  store: InMemoryGoogleAuthStore;
  provider: GoogleOidcProvider;
  getNonce(): string;
} {
  let currentNonce = "";
  const provider: GoogleOidcProvider = {
    authorizationUrl: ({ state, nonce, codeChallenge }) => {
      currentNonce = nonce;
      const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      url.searchParams.set("state", state);
      url.searchParams.set("nonce", nonce);
      url.searchParams.set("code_challenge", codeChallenge);
      return url.toString();
    },
    exchangeAndVerify: vi.fn(async () => ({
      ...profile,
      nonce: currentNonce,
    })) as unknown as GoogleOidcProvider["exchangeAndVerify"],
  };
  return {
    service: new GoogleOAuthService(config, store, provider),
    store,
    provider,
    getNonce: () => currentNonce,
  };
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function signedIdToken(
  privateKey: CryptoKey,
  claims: Record<string, unknown> = {},
  overrides: {
    audience?: string | string[];
    expiresAt?: number;
    includeExpiry?: boolean;
  } = {}
): Promise<string> {
  let jwt = new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer("https://accounts.google.com")
    .setAudience(overrides.audience ?? config.clientId)
    .setSubject("google-subject")
    .setIssuedAt();
  if (overrides.includeExpiry !== false) {
    jwt = jwt.setExpirationTime(
      overrides.expiresAt ?? Math.floor(Date.now() / 1000) + 3600
    );
  }
  return jwt.sign(privateKey);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Google OIDC configuration and token validation", () => {
  it("fails closed for missing or unsafe callback configuration", () => {
    expect(readGoogleOAuthConfig({})).toBeNull();
    expect(
      readGoogleOAuthConfig({
        GOOGLE_CLIENT_ID: "client",
        GOOGLE_CLIENT_SECRET: "secret",
        GOOGLE_REDIRECT_URI: "https://api.example.test/auth/google/callback",
        GOOGLE_OAUTH_SUCCESS_URL: "https://attacker.example/callback",
      })
    ).toBeNull();
    expect(
      readGoogleOAuthConfig({
        GOOGLE_CLIENT_ID: "client",
        GOOGLE_CLIENT_SECRET: "secret",
        GOOGLE_REDIRECT_URI: "http://api.example.test/auth/google/callback",
        GOOGLE_OAUTH_SUCCESS_URL: "https://game.example.test/auth/google/callback",
      })
    ).toBeNull();
  });

  it("requests only OIDC profile scopes and authorization code with PKCE", () => {
    const provider = createGoogleOidcProvider(config);
    const url = new URL(
      provider.authorizationUrl({
        state: "state",
        nonce: "nonce",
        codeChallenge: "challenge",
      })
    );
    expect(url.origin).toBe("https://accounts.google.com");
    expect(url.searchParams.get("scope")).toBe("openid email profile");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe(config.redirectUri);
    expect(url.searchParams.has("redirect_to")).toBe(false);
  });

  it("accepts a signed, unexpired token with matching issuer, audience and verified email", async () => {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const token = await signedIdToken(privateKey, {
      nonce: "nonce-value",
      email: "Alice@Example.com",
      email_verified: true,
      name: "Alice",
      picture: "https://images.example.test/alice.png",
    });
    await expect(
      verifyGoogleIdToken(token, config.clientId, { jwks: publicKey })
    ).resolves.toMatchObject({
      sub: "google-subject",
      email: "alice@example.com",
      nonce: "nonce-value",
      name: "Alice",
    });
  });

  it("rejects invalid signatures, expired tokens, and the wrong audience", async () => {
    const keyPair = await generateKeyPair("RS256");
    const otherKeyPair = await generateKeyPair("RS256");
    const claims = {
      nonce: "nonce",
      email: "alice@example.com",
      email_verified: true,
    };
    const valid = await signedIdToken(keyPair.privateKey, claims);
    await expect(
      verifyGoogleIdToken(valid, config.clientId, { jwks: otherKeyPair.publicKey })
    ).rejects.toThrow();

    const expired = await signedIdToken(keyPair.privateKey, claims, {
      expiresAt: Math.floor(Date.now() / 1000) - 30,
    });
    await expect(
      verifyGoogleIdToken(expired, config.clientId, { jwks: keyPair.publicKey })
    ).rejects.toThrow();

    const wrongAudience = await signedIdToken(keyPair.privateKey, claims, {
      audience: "another-client",
    });
    await expect(
      verifyGoogleIdToken(wrongAudience, config.clientId, { jwks: keyPair.publicKey })
    ).rejects.toThrow();
  });

  it("rejects tokens with unverified, missing, or absent expiry claims", async () => {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const unverified = await signedIdToken(privateKey, {
      nonce: "nonce",
      email: "alice@example.com",
      email_verified: false,
    });
    await expect(
      verifyGoogleIdToken(unverified, config.clientId, { jwks: publicKey })
    ).rejects.toThrow();

    const missingEmail = await signedIdToken(privateKey, {
      nonce: "nonce",
      email_verified: true,
    });
    await expect(
      verifyGoogleIdToken(missingEmail, config.clientId, { jwks: publicKey })
    ).rejects.toThrow();

    const missingExpiry = await signedIdToken(
      privateKey,
      {
        nonce: "nonce",
        email: "alice@example.com",
        email_verified: true,
      },
      { includeExpiry: false }
    );
    await expect(
      verifyGoogleIdToken(missingExpiry, config.clientId, { jwks: publicKey })
    ).rejects.toThrow();
  });
});

describe("Google login and explicit account linking", () => {
  it("creates a verified new account, signs in a linked subject, and consumes callback state once", async () => {
    const { service, store } = makeService();
    const firstStart = await service.start({ intent: "login" });
    const first = await service.completeCallback(
      firstStart.state,
      "provider-code",
      firstStart.state
    );
    expect(first?.result.status).toBe("ok");
    if (first?.result.status !== "ok" || !first.exchangeCode) {
      throw new Error("Expected Google login to create an account");
    }
    expect(store.users.get(first.result.userId)).toMatchObject({
      email: "alice@example.com",
      emailVerified: true,
    });
    await expect(
      service.completeCallback(firstStart.state, "provider-code", firstStart.state)
    ).resolves.toBeNull();

    const secondStart = await service.start({ intent: "login" });
    const second = await service.completeCallback(
      secondStart.state,
      "provider-code",
      secondStart.state
    );
    expect(second?.result).toEqual(first.result);
    const codeHash = hash(first.exchangeCode);
    const exchange = await store.findExchangeCode(codeHash);
    expect(exchange).toEqual({ intent: "login", userId: first.result.userId });
    await expect(
      store.consumeExchangeCode({
        codeHash,
        intent: "login",
        userId: first.result.userId,
        sessionTokenHash: null,
      })
    ).resolves.toBe("consumed");
    await expect(
      store.consumeExchangeCode({
        codeHash,
        intent: "login",
        userId: first.result.userId,
        sessionTokenHash: null,
      })
    ).resolves.toBe("invalid");
  });

  it("requires explicit linking when a verified email matches a local account", async () => {
    const store = new InMemoryGoogleAuthStore();
    store.localAccounts.set("local:alice", "Alice@example.com");
    store.users.set("local:alice", {
      email: null,
      emailVerified: false,
      name: "alice",
      picture: "",
    });
    const { service } = makeService(store);
    const started = await service.start({ intent: "login" });
    const result = await service.completeCallback(
      started.state,
      "provider-code",
      started.state
    );
    expect(result?.result).toEqual({ status: "account_link_required" });
    expect(store.identities.size).toBe(0);
  });

  it("links only for a matching verified email and the exact initiating session", async () => {
    const store = new InMemoryGoogleAuthStore();
    store.localAccounts.set("local:alice", "alice@example.com");
    store.users.set("local:alice", {
      email: null,
      emailVerified: false,
      name: "alice",
      picture: "",
    });
    const { service } = makeService(store);
    const started = await service.start({
      intent: "link",
      userId: "local:alice",
      sessionToken: "session-token-A",
    });
    const result = await service.completeCallback(started.state, "provider-code");
    expect(result?.result).toEqual({ status: "ok", userId: "local:alice" });
    if (!result?.exchangeCode) throw new Error("Expected a link exchange code");
    expect(store.identities.has("google-subject-1")).toBe(false);

    const codeHash = hash(result.exchangeCode);
    await expect(
      store.consumeExchangeCode({
        codeHash,
        intent: "link",
        userId: "local:alice",
        sessionTokenHash: hashSessionToken("session-token-B"),
      })
    ).resolves.toBe("session_mismatch");
    expect(store.identities.has("google-subject-1")).toBe(false);
    await expect(
      store.consumeExchangeCode({
        codeHash,
        intent: "link",
        userId: "local:alice",
        sessionTokenHash: hashSessionToken("session-token-A"),
      })
    ).resolves.toBe("consumed");
    expect(store.identities.get("google-subject-1")).toBe("local:alice");
  });

  it("rejects linking when the verified Google email does not match the signed-in user", async () => {
    const store = new InMemoryGoogleAuthStore();
    store.localAccounts.set("local:alice", "alice@example.com");
    store.users.set("local:alice", {
      email: null,
      emailVerified: false,
      name: "alice",
      picture: "",
    });
    const { service } = makeService(store, {
      sub: "google-subject-2",
      email: "other@example.com",
      name: "Other",
      picture: "",
    });
    const started = await service.start({
      intent: "link",
      userId: "local:alice",
      sessionToken: "session-token",
    });
    const result = await service.completeCallback(started.state, "provider-code");
    expect(result?.result).toEqual({ status: "email_mismatch" });
    expect(store.identities.size).toBe(0);
  });

  it("rolls back a partial identity transaction when identity persistence fails", async () => {
    const statements: string[] = [];
    const query = vi.fn(async (sql: string) => {
      statements.push(sql);
      if (sql.includes("INSERT INTO google_identities")) {
        throw new Error("forced identity insert failure");
      }
      return { rows: [], rowCount: 0 };
    });
    const client = {
      query,
      release: vi.fn(),
    } as unknown as PoolClient;
    const pool = {
      connect: vi.fn(async () => client),
    } as unknown as Pool;
    const store = new PgGoogleAuthStore(pool);

    await expect(
      store.completeAuthorization({
        profile: {
          sub: "subject",
          email: "alice@example.com",
          name: "Alice",
          picture: "",
        },
        intent: "login",
        userId: null,
        sessionTokenHash: null,
        exchangeCodeHash: "code-hash",
        exchangeCodeExpiresAt: new Date(Date.now() + 60_000),
      })
    ).rejects.toThrow("forced identity insert failure");

    expect(statements.some((sql) => sql.includes("INSERT INTO users"))).toBe(true);
    expect(statements).toContain("ROLLBACK");
    expect(statements.some((sql) => sql.includes("google_exchange_codes"))).toBe(false);
    expect(client.release).toHaveBeenCalledOnce();
  });

  it("rolls back link mutation and leaves its exchange code unconsumed on failure", async () => {
    const statements: string[] = [];
    const query = vi.fn(async (sql: string) => {
      statements.push(sql);
      if (sql.includes("FROM google_exchange_codes")) {
        return {
          rows: [
            {
              intent: "link",
              user_id: "local:alice",
              session_token_hash: "session-hash",
              google_sub: "google-sub",
              google_email: "alice@example.com",
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("deleted_at IS NULL")) {
        return { rows: [{ user_id: "local:alice" }], rowCount: 1 };
      }
      if (sql.includes("FROM local_accounts")) {
        return { rows: [{ email: "alice@example.com" }], rowCount: 1 };
      }
      if (sql.includes("SELECT email FROM users")) {
        return { rows: [{ email: null }], rowCount: 1 };
      }
      if (sql.includes("FROM google_identities")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("INSERT INTO google_identities")) {
        throw new Error("forced link insert failure");
      }
      return { rows: [], rowCount: 0 };
    });
    const client = {
      query,
      release: vi.fn(),
    } as unknown as PoolClient;
    const pool = {
      connect: vi.fn(async () => client),
      query,
    } as unknown as Pool;
    const store = new PgGoogleAuthStore(pool);

    await expect(
      store.consumeExchangeCode({
        codeHash: "code-hash",
        intent: "link",
        userId: "local:alice",
        sessionTokenHash: "session-hash",
      })
    ).rejects.toThrow("forced link insert failure");

    expect(statements.some((sql) => sql.includes("UPDATE users"))).toBe(true);
    expect(statements).toContain("ROLLBACK");
    expect(
      statements.some((sql) => sql.includes("DELETE FROM google_exchange_codes"))
    ).toBe(false);
    expect(client.release).toHaveBeenCalledOnce();
  });
});
