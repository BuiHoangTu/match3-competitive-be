import { createServer } from "http";
import type { AddressInfo } from "net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MatchmakingService } from "../MatchmakingService";
import { createMatchmakingHttpHandler, _resetAuthRateLimiterForTests } from "../matchmakingHttp";
import { RoomManager } from "../RoomManager";
import { NullPersistenceAdapter } from "../persistence/PersistenceAdapter";
import {
  InMemoryGoogleAuthStore,
  type GoogleIdentityProfile,
} from "../persistence/GoogleAuthStore";
import {
  GoogleOAuthService,
  type GoogleOAuthConfig,
  type GoogleOidcProvider,
} from "../GoogleOAuth";
import {
  _resetForTests,
  initSessionSecret,
  signSession,
} from "../LocalSessionSigner";

const config: GoogleOAuthConfig = {
  clientId: "test-client",
  clientSecret: "test-secret",
  redirectUri: "https://api.example.test/auth/google/callback",
  successUrl: "https://game.example.test/auth/google/callback",
};

function makeGoogleAuth(
  store: InMemoryGoogleAuthStore,
  profile: GoogleIdentityProfile = {
    sub: "google-subject",
    email: "alice@example.com",
    name: "Alice",
    picture: "",
  }
): GoogleOAuthService {
  let currentNonce = "";
  const provider: GoogleOidcProvider = {
    authorizationUrl({ state, nonce }) {
      currentNonce = nonce;
      return `https://accounts.google.com/o/oauth2/v2/auth?state=${state}`;
    },
    async exchangeAndVerify() {
      return { ...profile, nonce: currentNonce };
    },
  };
  return new GoogleOAuthService(config, store, provider);
}

async function withHttpServer<T>(
  fn: (baseUrl: string) => Promise<T>,
  googleAuth: GoogleOAuthService
): Promise<T> {
  const roomManager = new RoomManager();
  const matchmaking = new MatchmakingService(roomManager, null, 5000);
  const handler = createMatchmakingHttpHandler({
    roomManager,
    matchmaking,
    persistence: NullPersistenceAdapter,
    googleAuth,
  });
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    matchmaking.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

beforeEach(() => {
  _resetForTests();
  initSessionSecret("1".repeat(64));
  _resetAuthRateLimiterForTests();
});

afterEach(() => {
  _resetForTests();
  _resetAuthRateLimiterForTests();
});

describe("Google auth HTTP contract", () => {
  it("redirects login through Google, sets a Lax state cookie, and exchanges a single-use code", async () => {
    const store = new InMemoryGoogleAuthStore();
    const service = makeGoogleAuth(store);

    await withHttpServer(async (baseUrl) => {
      const start = await fetch(`${baseUrl}/auth/google/start?intent=login`, {
        redirect: "manual",
      });
      expect(start.status).toBe(302);
      expect(start.headers.get("location")).toContain(
        "https://accounts.google.com/o/oauth2/v2/auth"
      );
      const cookie = start.headers.get("set-cookie") ?? "";
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("SameSite=Lax");
      const state = new URL(start.headers.get("location")!).searchParams.get("state")!;

      const callback = await fetch(
        `${baseUrl}/auth/google/callback?code=provider-code&state=${state}`,
        {
          redirect: "manual",
          headers: { Cookie: `google_oauth_state=${state}` },
        }
      );
      expect(callback.status).toBe(302);
      expect(callback.headers.get("cache-control")).toContain("no-store");
      expect(callback.headers.get("referrer-policy")).toBe("no-referrer");
      const destination = new URL(callback.headers.get("location")!);
      expect(destination.origin).toBe("https://game.example.test");
      expect(destination.pathname).toBe("/auth/google/callback");
      expect(destination.searchParams.get("state")).toBe(state);
      const code = destination.searchParams.get("code");
      expect(code).toBeTruthy();

      const exchange = await fetch(`${baseUrl}/auth/google/exchange`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      expect(exchange.status).toBe(200);
      const session = await exchange.json();
      expect(session).toMatchObject({ userId: expect.any(String) });
      expect(session.sessionToken.split(".")).toHaveLength(3);
      expect(typeof session.expiresAt).toBe("number");

      const replay = await fetch(`${baseUrl}/auth/google/exchange`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      expect(replay.status).toBe(400);
      expect(await replay.json()).toEqual({ code: "INVALID_OR_EXPIRED_CODE" });
    }, service);
  });

  it("requires the exact starting session to redeem an explicit link code", async () => {
    const store = new InMemoryGoogleAuthStore();
    store.localAccounts.set("local:alice", "alice@example.com");
    store.users.set("local:alice", {
      email: null,
      emailVerified: false,
      name: "alice",
      picture: "",
    });
    const service = makeGoogleAuth(store);
    const originalSession = signSession({ userId: "local:alice" }).token;
    const otherSession = signSession({
      userId: "local:alice",
      now: Date.now() + 10_000,
    }).token;

    await withHttpServer(async (baseUrl) => {
      const start = await fetch(`${baseUrl}/auth/google/start`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${originalSession}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ intent: "link" }),
      });
      expect(start.status).toBe(200);
      const startBody = await start.json();
      expect(startBody.authorizationUrl).toContain("accounts.google.com");
      const state = startBody.state as string;
      const callback = await fetch(
        `${baseUrl}/auth/google/callback?code=provider-code&state=${state}`,
        { redirect: "manual" }
      );
      expect(callback.status).toBe(302);
      const redirect = new URL(callback.headers.get("location")!);
      expect(redirect.searchParams.get("state")).toBe(state);
      const code = redirect.searchParams.get("code");
      expect(store.identities.has("google-subject")).toBe(false);

      const mismatch = await fetch(`${baseUrl}/auth/google/exchange`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${otherSession}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ code }),
      });
      expect(mismatch.status).toBe(403);
      expect(await mismatch.json()).toEqual({ code: "LINK_SESSION_MISMATCH" });

      const exchange = await fetch(`${baseUrl}/auth/google/exchange`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${originalSession}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ code }),
      });
      expect(exchange.status).toBe(200);
      expect(await exchange.json()).toEqual({
        linked: true,
        userId: "local:alice",
      });
      expect(store.identities.get("google-subject")).toBe("local:alice");
    }, service);
  });

  it("does not link before exchange and returns a generic conflict if eligibility changes", async () => {
    const store = new InMemoryGoogleAuthStore();
    store.localAccounts.set("local:alice", "alice@example.com");
    store.users.set("local:alice", {
      email: null,
      emailVerified: false,
      name: "alice",
      picture: "",
    });
    const service = makeGoogleAuth(store);
    const sessionToken = signSession({ userId: "local:alice" }).token;

    await withHttpServer(async (baseUrl) => {
      const start = await fetch(`${baseUrl}/auth/google/start`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${sessionToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ intent: "link" }),
      });
      const { state } = await start.json();
      const callback = await fetch(
        `${baseUrl}/auth/google/callback?code=provider-code&state=${state}`,
        { redirect: "manual" }
      );
      const code = new URL(callback.headers.get("location")!).searchParams.get("code");
      expect(store.identities.size).toBe(0);
      store.localAccounts.set("local:alice", "changed@example.com");

      const exchange = await fetch(`${baseUrl}/auth/google/exchange`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${sessionToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ code }),
      });
      expect(exchange.status).toBe(409);
      expect(await exchange.json()).toEqual({ code: "GOOGLE_LINK_CONFLICT" });
      expect(store.identities.size).toBe(0);
    }, service);
  });

  it("redirects a correlated provider failure with only a generic error and state", async () => {
    let flowState = "";
    const provider: GoogleOidcProvider = {
      authorizationUrl({ state }) {
        flowState = state;
        return `https://accounts.google.com/o/oauth2/v2/auth?state=${state}`;
      },
      async exchangeAndVerify() {
        throw new Error("provider details must not reach the browser");
      },
    };
    const service = new GoogleOAuthService(
      config,
      new InMemoryGoogleAuthStore(),
      provider
    );

    await withHttpServer(async (baseUrl) => {
      const start = await fetch(`${baseUrl}/auth/google/start?intent=login`, {
        redirect: "manual",
      });
      const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
      const callback = await fetch(
        `${baseUrl}/auth/google/callback?code=provider-code&state=${state}`,
        {
          redirect: "manual",
          headers: { Cookie: `google_oauth_state=${state}` },
        }
      );
      const destination = new URL(callback.headers.get("location")!);
      expect(destination.searchParams.get("error")).toBe("google_auth_failed");
      expect(destination.searchParams.get("state")).toBe(state);
      expect(destination.searchParams.has("code")).toBe(false);
      expect(destination.toString()).not.toContain("provider details");
      expect(flowState).toBe(state);
    }, service);
  });

  it("redirects an email match to the generic explicit-link-required callback outcome", async () => {
    const store = new InMemoryGoogleAuthStore();
    store.localAccounts.set("local:alice", "alice@example.com");
    store.users.set("local:alice", {
      email: null,
      emailVerified: false,
      name: "alice",
      picture: "",
    });
    const service = makeGoogleAuth(store);

    await withHttpServer(async (baseUrl) => {
      const start = await fetch(`${baseUrl}/auth/google/start?intent=login`, {
        redirect: "manual",
      });
      const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
      const callback = await fetch(
        `${baseUrl}/auth/google/callback?code=provider-code&state=${state}`,
        {
          redirect: "manual",
          headers: { Cookie: `google_oauth_state=${state}` },
        }
      );
      const destination = new URL(callback.headers.get("location")!);
      expect(destination.searchParams.get("error")).toBe("google_link_required");
      expect(destination.searchParams.get("state")).toBe(state);
      expect(destination.searchParams.has("code")).toBe(false);
      expect(store.identities.size).toBe(0);
    }, service);
  });
});
