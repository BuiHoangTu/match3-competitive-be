/**
 * Google OAuth exchange — unit + endpoint tests (POST /auth/google).
 *
 * Pure tests cover the claims → identity mapping and the GoogleTokenExchange
 * wrapper with an injected verifier. Endpoint tests spin up the real
 * matchmaking HTTP handler and drive it with a stubbed verifier.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer } from "http";
import type { AddressInfo } from "net";
import {
  createMatchmakingHttpHandler,
  _resetAuthRateLimiterForTests,
} from "../matchmakingHttp";
import { RoomManager } from "../RoomManager";
import { MatchmakingService } from "../MatchmakingService";
import { NullPersistenceAdapter, type PersistenceAdapter } from "../persistence/PersistenceAdapter";
import { InMemoryUserStore } from "../persistence/UserStore";
import { initSessionSecret, _resetForTests } from "../LocalSessionSigner";
import { verifyToken, clearTokenCache } from "../AuthMiddleware";
import {
  GOOGLE_AUTH_DISABLED,
  GOOGLE_AUTH_FAILED,
  BAD_ID_TOKEN,
} from "../constants";
import {
  GoogleAuthError,
  GoogleTokenExchange,
  googleUserIdentity,
  googleVerifyAudiences,
  createGoogleTokenExchange,
  RealGoogleIdTokenVerifier,
  type GoogleIdTokenVerifier,
  type GoogleTokenClaims,
  type GoogleUserIdentity,
} from "../GoogleTokenExchange";

beforeEach(() => {
  _resetForTests();
  initSessionSecret("0".repeat(64));
  clearTokenCache();
  _resetAuthRateLimiterForTests();
});
afterEach(() => {
  clearTokenCache();
  _resetAuthRateLimiterForTests();
});

// ─── Pure mapping + exchange unit tests ───────────────────────────────────────

describe("googleUserIdentity", () => {
  it("maps claims to a google:-prefixed userId with name and picture", () => {
    const identity = googleUserIdentity({
      sub: "115580581536666809292",
      name: "Jane D.",
      picture: "https://a.com/1.png",
    });
    expect(identity).toEqual({
      userId: "google:115580581536666809292",
      displayName: "Jane D.",
      avatarUrl: "https://a.com/1.png",
    });
  });

  it("yields empty display fields when name/picture are absent", () => {
    const identity = googleUserIdentity({ sub: "42" });
    expect(identity).toEqual({
      userId: "google:42",
      displayName: "",
      avatarUrl: "",
    });
  });

  it("throws GOOGLE_AUTH_FAILED when sub is missing", () => {
    expect(() => googleUserIdentity({ name: "No Sub" })).toThrow(
      expect.objectContaining({ code: GOOGLE_AUTH_FAILED })
    );
  });
});

describe("RealGoogleIdTokenVerifier", () => {
  it("is constructible with an audience list", () => {
    const verifier = new RealGoogleIdTokenVerifier(["cid-123"]);
    expect(verifier).toBeInstanceOf(RealGoogleIdTokenVerifier);
  });
});

describe("googleVerifyAudiences", () => {
  it("prefers GOOGLE_CLIENT_ID and appends platform ids from GOOGLE_CLIENT_IDS", () => {
    expect(
      googleVerifyAudiences({
        GOOGLE_CLIENT_ID: "web.apps.googleusercontent.com",
        GOOGLE_CLIENT_IDS: "web.apps.googleusercontent.com,android.apps.googleusercontent.com",
      })
    ).toEqual(["web.apps.googleusercontent.com", "android.apps.googleusercontent.com"]);
  });

  it("returns just the primary id when GOOGLE_CLIENT_IDS is unset", () => {
    expect(
      googleVerifyAudiences({ GOOGLE_CLIENT_ID: "web.apps.googleusercontent.com" })
    ).toEqual(["web.apps.googleusercontent.com"]);
  });

  it("returns an empty list when nothing is configured", () => {
    expect(googleVerifyAudiences({})).toEqual([]);
  });

  it("createGoogleTokenExchange returns null when nothing is configured", () => {
    expect(createGoogleTokenExchange({})).toBeNull();
  });
});

describe("GoogleTokenExchange.exchange", () => {
  it("returns the mapped identity when the verifier succeeds", async () => {
    const verifier: GoogleIdTokenVerifier = {
      async verifyIdToken(idToken) {
        expect(idToken).toBe("stub-id-token");
        return { sub: "7", name: "Bob", picture: "https://a.com/b.png" };
      },
    };
    const exchange = new GoogleTokenExchange(verifier);
    await expect(exchange.exchange("stub-id-token")).resolves.toEqual({
      userId: "google:7",
      displayName: "Bob",
      avatarUrl: "https://a.com/b.png",
    } satisfies GoogleUserIdentity);
  });

  it("wraps verifier failures into GoogleAuthError(GOOGLE_AUTH_FAILED)", async () => {
    const verifier: GoogleIdTokenVerifier = {
      async verifyIdToken() {
        throw new Error("signature mismatch");
      },
    };
    const exchange = new GoogleTokenExchange(verifier);
    const err = await exchange.exchange("bad-token").catch((e) => e);
    expect(err).toBeInstanceOf(GoogleAuthError);
    expect(err.code).toBe(GOOGLE_AUTH_FAILED);
  });
});

// ─── Endpoint tests — POST /auth/google ───────────────────────────────────────

class StubVerifier implements GoogleIdTokenVerifier {
  verifyCalls = 0;
  constructor(private readonly result: GoogleTokenClaims | Error) {}
  async verifyIdToken(_idToken: string): Promise<GoogleTokenClaims> {
    this.verifyCalls++;
    if (this.result instanceof Error) throw this.result;
    return this.result;
  }
}

function adapterWith(userStore: InMemoryUserStore): PersistenceAdapter {
  return {
    userStore,
    matchHistoryStore: NullPersistenceAdapter.matchHistoryStore,
    userProgressStore: NullPersistenceAdapter.userProgressStore,
    userRewardsStore: NullPersistenceAdapter.userRewardsStore,
  };
}

async function withTestServer<T>(
  fn: (port: number) => Promise<T>,
  opts: { googleTokenExchange?: GoogleTokenExchange | null; userStore?: InMemoryUserStore } = {}
): Promise<T> {
  const roomManager = new RoomManager();
  const matchmaking = new MatchmakingService(roomManager, null, 5000, 5 * 60 * 1000);
  const userStore = opts.userStore ?? new InMemoryUserStore();
  const handler = createMatchmakingHttpHandler({
    roomManager,
    matchmaking,
    persistence: adapterWith(userStore),
    googleTokenExchange: opts.googleTokenExchange ?? null,
  });
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    return await fn(port);
  } finally {
    matchmaking.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function postJson(
  port: number,
  path: string,
  body: object
): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const GOOD_CLAIMS: GoogleTokenClaims = {
  sub: "115580581536666809292",
  name: "Jane D.",
  picture: "https://a.com/jane.png",
};

describe("POST /auth/google", () => {
  it("201 returns sessionToken + userId + displayName and upserts the user", async () => {
    const verifier = new StubVerifier(GOOD_CLAIMS);
    const exchange = new GoogleTokenExchange(verifier);
    const userStore = new InMemoryUserStore();
    await withTestServer(
      async (port) => {
        const r = await postJson(port, "/auth/google", { idToken: "google-id-token" });
        expect(r.status).toBe(201);
        expect(r.body.sessionToken.split(".")).toHaveLength(3);
        expect(r.body.userId).toBe("google:115580581536666809292");
        expect(r.body.displayName).toBe("Jane D.");
        expect(r.body.expiresAt).toBeGreaterThan(Date.now());

        // Exchange returns an app session token verifiable via verifyToken
        await expect(verifyToken(r.body.sessionToken)).resolves.toMatchObject({
          userId: "google:115580581536666809292",
        });

        // Users table upserted with provider google.com (display data from Google)
        const row = await userStore.findById("google:115580581536666809292");
        expect(row).toMatchObject({
          displayName: "Jane D.",
          avatarUrl: "https://a.com/jane.png",
          provider: "google.com",
        });

        // Session token works against a second exchange call's session.
        expect(verifier.verifyCalls).toBe(1);
      },
      { googleTokenExchange: exchange, userStore }
    );
  });

  it("sessionToken from the exchange works against /matchmaking/join", async () => {
    const exchange = new GoogleTokenExchange(new StubVerifier(GOOD_CLAIMS));
    await withTestServer(async (port) => {
      const r = await postJson(port, "/auth/google", { idToken: "google-id-token" });
      expect(r.status).toBe(201);
      const join = await fetch(`http://127.0.0.1:${port}/matchmaking/join`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${r.body.sessionToken}`,
        },
        body: JSON.stringify({ mode: "pve" }),
      });
      expect(join.status).toBe(200);
      expect((await join.json()).queued).toBe(true);
    }, { googleTokenExchange: exchange });
  });

  it("400 BAD_ID_TOKEN when idToken is missing or blank", async () => {
    const exchange = new GoogleTokenExchange(new StubVerifier(GOOD_CLAIMS));
    await withTestServer(async (port) => {
      const r1 = await postJson(port, "/auth/google", {});
      expect(r1.status).toBe(400);
      expect(r1.body.code).toBe(BAD_ID_TOKEN);
      const r2 = await postJson(port, "/auth/google", { idToken: "   " });
      expect(r2.status).toBe(400);
      expect(r2.body.code).toBe(BAD_ID_TOKEN);
    }, { googleTokenExchange: exchange });
  });

  it("503 GOOGLE_AUTH_DISABLED when no exchange is configured", async () => {
    await withTestServer(async (port) => {
      const r = await postJson(port, "/auth/google", { idToken: "x" });
      expect(r.status).toBe(503);
      expect(r.body.code).toBe(GOOGLE_AUTH_DISABLED);
    }, { googleTokenExchange: null });
  });

  it("401 GOOGLE_AUTH_FAILED when the verifier rejects the token", async () => {
    const exchange = new GoogleTokenExchange(new StubVerifier(new Error("invalid_token")));
    await withTestServer(async (port) => {
      const r = await postJson(port, "/auth/google", { idToken: "bad-token" });
      expect(r.status).toBe(401);
      expect(r.body.code).toBe(GOOGLE_AUTH_FAILED);
    }, { googleTokenExchange: exchange });
  });

  it("401 GOOGLE_AUTH_DISABLED→503 mapping: exchange that reports disabled returns 503", async () => {
    // Defensive: if the exchange ever throws GOOGLE_AUTH_DISABLED the client
    // should still learn the server is not configured for Google sign-in.
    class DisabledExchange {
      async exchange(): Promise<GoogleUserIdentity> {
        throw new GoogleAuthError(GOOGLE_AUTH_DISABLED, "not configured");
      }
    }
    await withTestServer(async (port) => {
      const r = await postJson(port, "/auth/google", { idToken: "x" });
      expect(r.status).toBe(503);
      expect(r.body.code).toBe(GOOGLE_AUTH_DISABLED);
    }, { googleTokenExchange: new DisabledExchange() as unknown as GoogleTokenExchange });
  });

  it("405 on non-POST methods", async () => {
    const exchange = new GoogleTokenExchange(new StubVerifier(GOOD_CLAIMS));
    await withTestServer(async (port) => {
      const res = await fetch(`http://127.0.0.1:${port}/auth/google`);
      expect(res.status).toBe(405);
      expect((await res.json()).code).toBe("METHOD_NOT_ALLOWED");
    }, { googleTokenExchange: exchange });
  });
});
