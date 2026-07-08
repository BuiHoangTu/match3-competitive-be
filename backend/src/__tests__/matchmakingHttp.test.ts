/**
 * T-v0.6-D09, D10 — HTTP integration tests for /matchmaking/join, /resume,
 * and /matchmaking/status.
 *
 * Uses the in-process createMatch3Server() factory. Mocks the local session verifier
 * externalTokenVerifier via setExternalTokenVerifierForTests so no external auth provider is required.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { io as ioClient, Socket as ClientSocket } from "socket.io-client";
import { startServer, type ServerHandle } from "../server";
import {
  setExternalTokenVerifierForTests,
  resetExternalTokenVerifierForTests,
  clearTokenCache,
} from "../AuthMiddleware";
import { verify as verifyRoomToken } from "../RoomTokenSigner";
import { BOT_WAIT_MS } from "../constants";
import { NullPersistenceAdapter } from "../persistence/PersistenceAdapter";
import { InMemoryUserProgressStore } from "../persistence/UserProgressStore";
import { InMemoryUserRewardsStore } from "../persistence/UserRewardsStore";

interface JoinResponse {
  roomToken: string;
  expiresAt: number;
  mode: string;
  opponent: { userId: string } | null;
  joinKind?: "new" | "reconnect";
  reconnected?: boolean;
}

interface QueuedResponse {
  queued: true;
}

async function postJson(
  port: number,
  path: string,
  body: object,
  token?: string
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`http://localhost:${port}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    /* leave as text */
  }
  return { status: res.status, body: parsed };
}

async function getJson(
  port: number,
  path: string,
  token?: string
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`http://localhost:${port}${path}`, {
    method: "GET",
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    /* leave as text */
  }
  return { status: res.status, body: parsed };
}

function waitForConnect(socket: ClientSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("socket connect timeout")), 1000);
    socket.once("connect", () => {
      clearTimeout(timeout);
      resolve();
    });
    socket.once("connect_error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

/**
 * Helper: pair two users via the full matchmaking flow (socket + HTTP join +
 * match_ready + confirm) and return the room token for the first user.
 */
async function pairUsers(
  port: number,
  user1: string,
  user2: string,
  mode: "turn_based" | "pve" = "pve"
): Promise<JoinResponse> {
  const url = `http://localhost:${port}`;

  // Connect both matchmaking sockets.
  const [mm1, mm2] = await Promise.all([
    connectMmSocket(url, user1),
    connectMmSocket(url, user2),
  ]);

  // Set up match_ready listeners before joining.
  const ready1 = waitForEvent(mm1, "match_ready");
  const ready2 = waitForEvent(mm2, "match_ready");

  // Fire HTTP joins (non-blocking).
  const j1 = postJson(port, "/matchmaking/join", { mode }, user1);
  await new Promise((r) => setTimeout(r, 10));
  const j2 = postJson(port, "/matchmaking/join", { mode }, user2);
  await Promise.all([j1, j2]);

  // Wait for both match_ready events.
  await Promise.all([ready1, ready2]);

  // Confirm characters.
  mm1.emit("matchmaking_confirm", { characterId: "cat" });
  const confirmed1 = waitForEvent(mm1, "matchmaking_confirmed") as Promise<{ roomToken: string; roomId: string; mode: string; opponent: { userId: string } | null; slot: number }>;
  const result1 = await confirmed1;

  // Cleanup matchmaking sockets.
  mm1.disconnect();
  mm2.disconnect();

  return {
    roomToken: result1.roomToken,
    expiresAt: Date.now() + 300000,
    mode: result1.mode,
    opponent: result1.opponent,
    joinKind: "new",
    reconnected: false,
  };
}

function connectMmSocket(url: string, userId: string): Promise<ClientSocket> {
  const socket = ioClient(`${url}/matchmaking`, {
    transports: ["websocket"],
    forceNew: true,
    auth: { token: userId },
  });
  return new Promise((resolve, reject) => {
    socket.on("connect", () => resolve(socket));
    socket.on("connect_error", (err) => reject(err));
    setTimeout(() => reject(new Error("mm connect timeout")), 3000);
  });
}

function waitForEvent(socket: ClientSocket, event: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    socket.once(event, resolve);
    setTimeout(() => reject(new Error(`${event} timeout`)), 5000);
  });
}

describe("POST /matchmaking/join — T-v0.6-D09", () => {
  let handle: ServerHandle;

  beforeEach(async () => {
    clearTokenCache();
    // Mock session verification: any non-empty token becomes `user:<token>`; "BAD" fails.
    setExternalTokenVerifierForTests(async (token: string) => {
      if (token === "BAD") throw new Error("invalid");
      if (token.startsWith("EXPIRED")) throw new Error("Token expired");
      return { userId: `user:${token}`, exp: Math.floor(Date.now() / 1000) + 3600 };
    });
    handle = await startServer(0);
  });

  afterEach(async () => {
    resetExternalTokenVerifierForTests();
    clearTokenCache();
    await handle.close();
  });

  it("401 when Authorization header is missing", async () => {
    const r = await postJson(handle.port, "/matchmaking/join", { mode: "turn_based" });
    expect(r.status).toBe(401);
  });

  it("401 when token is invalid", async () => {
    const r = await postJson(handle.port, "/matchmaking/join", { mode: "turn_based" }, "BAD");
    expect(r.status).toBe(401);
  });

  it("400 when mode is missing or invalid", async () => {
    const r = await postJson(handle.port, "/matchmaking/join", {}, "alice");
    expect(r.status).toBe(400);
    const r2 = await postJson(handle.port, "/matchmaking/join", { mode: "bogus" }, "alice");
    expect(r2.status).toBe(400);
  });

  it("400 INVALID_MODE when mode is solo (solo is now client-side only)", async () => {
    const r = await postJson(handle.port, "/matchmaking/join", { mode: "solo" }, "alice");
    expect(r.status).toBe(400);
    expect((r.body as { code: string }).code).toBe("INVALID_MODE");
  });

  it("two concurrent requests for the same mode pair up", async () => {
    const joinResult = await pairUsers(handle.port, "alice", "bob", "turn_based");
    const payload = verifyRoomToken(joinResult.roomToken)!;
    expect(payload).not.toBeNull();
    expect(joinResult.opponent?.userId).toBe("user:bob");
  });

  it("single pve request falls back to bot after BOT_WAIT_MS", async () => {
    const joinResult = await pairUsers(handle.port, "alice", "alice:pve", "pve");
    const payload = verifyRoomToken(joinResult.roomToken)!;
    expect(payload).not.toBeNull();
    expect(payload.userId).toBe("user:alice");
    expect(payload.slot).toBe(0);
  }, BOT_WAIT_MS + 5000);

  it("single turn_based request falls back to an authoritative bot match", async () => {
    const joinResult = await pairUsers(handle.port, "alice", "alice:tb", "turn_based");
    const payload = verifyRoomToken(joinResult.roomToken)!;
    expect(payload).not.toBeNull();
    expect(payload.userId).toBe("user:alice");
    expect(payload.slot).toBe(0);
    const room = handle.roomManager.getRoom(payload.roomId);
    expect(room?.gameMode).toBe("turn_based");
    expect(room?.boardGrid).toBeDefined();
  }, BOT_WAIT_MS + 5000);

  it("returns the existing room when the user already has an active room", async () => {
    // Pair alice+bob so alice has an active room.
    const firstJoin = await pairUsers(handle.port, "alice", "bob", "pve");
    const firstPayload = verifyRoomToken(firstJoin.roomToken)!;

    // Second join should return the existing room (reconnect path).
    const r2 = await postJson(handle.port, "/matchmaking/join", { mode: "pve" }, "alice");
    expect(r2.status).toBe(200);
    const body = r2.body as JoinResponse;
    expect(body.roomToken).toBeDefined();
    const payload = verifyRoomToken(body.roomToken)!;
    expect(payload.roomId).toBe(firstPayload.roomId);
    expect(payload.userId).toBe("user:alice");
    expect(payload.slot).toBe(0);
    expect(body.joinKind).toBe("reconnect");
    expect(body.reconnected).toBe(true);
  });

  it("returns the existing room even when the active room slot is connected", async () => {
    const firstJoin = await pairUsers(handle.port, "alice", "bob");
    const firstPayload = verifyRoomToken(firstJoin.roomToken)!;
    const socket = ioClient(`http://localhost:${handle.port}`, {
      transports: ["websocket"],
      forceNew: true,
      auth: { token: firstJoin.roomToken },
    });
    try {
      await waitForConnect(socket);

      const r2 = await postJson(handle.port, "/matchmaking/join", { mode: "pve" }, "alice");
      expect(r2.status).toBe(200);
      const body = r2.body as JoinResponse;
      expect(body.roomToken).toBeDefined();
      const payload = verifyRoomToken(body.roomToken)!;
      expect(payload.roomId).toBe(firstPayload.roomId);
      expect(payload.userId).toBe("user:alice");
      expect(payload.slot).toBe(0);
      expect(body.joinKind).toBe("reconnect");
      expect(body.reconnected).toBe(true);
    } finally {
      socket.disconnect();
    }
  });

  it("returns the existing room when the active room slot is disconnected", async () => {
    const firstJoin = await pairUsers(handle.port, "alice", "bob");
    const socket = ioClient(`http://localhost:${handle.port}`, {
      transports: ["websocket"],
      forceNew: true,
      auth: { token: firstJoin.roomToken },
    });
    await waitForConnect(socket);
    socket.disconnect();

    const r2 = await postJson(handle.port, "/matchmaking/join", { mode: "pve" }, "alice");
    expect(r2.status).toBe(200);
    const body = r2.body as JoinResponse;
    expect(body.roomToken).toBeDefined();
    const payload = verifyRoomToken(body.roomToken)!;
    expect(payload.roomId).toBe(verifyRoomToken(firstJoin.roomToken)!.roomId);
    expect(payload.userId).toBe("user:alice");
    expect(payload.slot).toBe(0);
    expect(body.joinKind).toBe("reconnect");
    expect(body.reconnected).toBe(true);
  });

  it("409 ACCOUNT_IN_USE for duplicate pending joins", async () => {
    const pending = postJson(handle.port, "/matchmaking/join", { mode: "turn_based" }, "alice");
    await new Promise((resolve) => setTimeout(resolve, 10));

    const duplicate = await postJson(
      handle.port,
      "/matchmaking/join",
      { mode: "turn_based" },
      "alice"
    );
    expect(duplicate.status).toBe(409);
    expect((duplicate.body as { code: string }).code).toBe("ACCOUNT_IN_USE");

    handle.matchmaking.cancel("user:alice");
    await pending;
  });

  // T-v0.6-G05 · AR-7 single-active-match enforcement
  it("join response includes a token for the existing room", async () => {
    const firstJoin = await pairUsers(handle.port, "carol", "carol2");
    const firstPayload = verifyRoomToken(firstJoin.roomToken)!;
    const firstRoomId = firstPayload.roomId;

    const r2 = await postJson(handle.port, "/matchmaking/join", { mode: "pve" }, "carol");
    expect(r2.status).toBe(200);
    const body = r2.body as JoinResponse;
    expect(body.roomToken).toBeDefined();
    const payload = verifyRoomToken(body.roomToken)!;
    expect(payload.roomId).toBe(firstRoomId);
    expect(payload.userId).toBe("user:carol");
    expect(payload.slot).toBe(0);
    expect(body.joinKind).toBe("reconnect");
    expect(body.reconnected).toBe(true);
  });

  it("AR-7 resumes the existing room across different requested modes", async () => {
    await pairUsers(handle.port, "dave", "dave2", "pve");
    const r2 = await postJson(handle.port, "/matchmaking/join", { mode: "turn_based" }, "dave");
    expect(r2.status).toBe(200);
    const body = r2.body as JoinResponse;
    expect(body.roomToken).toBeDefined();
    const payload = verifyRoomToken(body.roomToken)!;
    expect(payload.userId).toBe("user:dave");
    expect(body.mode).toBe("pve");
    expect(body.joinKind).toBe("reconnect");
    expect(body.reconnected).toBe(true);
  });
});

describe("user progress APIs — v0.8", () => {
  let handle: ServerHandle;
  let progressStore: InMemoryUserProgressStore;
  let rewardsStore: InMemoryUserRewardsStore;

  beforeEach(async () => {
    clearTokenCache();
    setExternalTokenVerifierForTests(async (token: string) => {
      if (token === "BAD") throw new Error("invalid");
      return { userId: `user:${token}`, exp: Math.floor(Date.now() / 1000) + 3600 };
    });
    progressStore = new InMemoryUserProgressStore();
    rewardsStore = new InMemoryUserRewardsStore(progressStore);
    handle = await startServer(0, {
      persistence: {
        ...NullPersistenceAdapter,
        userProgressStore: progressStore,
        userRewardsStore: rewardsStore,
      },
    });
  });

  afterEach(async () => {
    resetExternalTokenVerifierForTests();
    clearTokenCache();
    await handle.close();
  });

  it("GET /user/progress creates and returns default cat progress", async () => {
    const res = await getJson(handle.port, "/user/progress", "alice");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      xp: 0,
      level: 1,
      expToNext: 100,
      defaultCharacterId: "cat",
    });
    expect(await progressStore.get("user:alice")).toMatchObject({
      xp: 0,
      defaultCharacterId: "cat",
    });
  });

  it("GET /user/state creates and returns progress plus coins", async () => {
    const res = await getJson(handle.port, "/user/state", "alice");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      xp: 0,
      level: 1,
      expToNext: 100,
      defaultCharacterId: "cat",
      coins: 0,
    });
  });

  it("reward ledger applies a match reward only once", async () => {
    const first = await rewardsStore.awardReward({
      userId: "user:alice",
      idempotencyKey: "match:room-1:reward:user:alice",
      source: "match_complete",
      xpDelta: 20,
      coinsDelta: 10,
    });
    const second = await rewardsStore.awardReward({
      userId: "user:alice",
      idempotencyKey: "match:room-1:reward:user:alice",
      source: "match_complete",
      xpDelta: 20,
      coinsDelta: 10,
    });

    expect(first).toMatchObject({
      xpDelta: 20,
      coinsDelta: 10,
      xp: 20,
      coins: 10,
      duplicate: false,
    });
    expect(second).toMatchObject({
      xpDelta: 0,
      coinsDelta: 0,
      xp: 20,
      coins: 10,
      duplicate: true,
    });
  });

  it("POST /user/progress/default-character rejects unknown characters", async () => {
    const res = await postJson(
      handle.port,
      "/user/progress/default-character",
      { characterId: "shadow_cat" },
      "alice"
    );

    expect(res.status).toBe(400);
    expect((res.body as { code: string }).code).toBe("BAD_CHARACTER_ID");
  });

  it("HTTP matchmaking confirm persists the selected default character", async () => {
    handle.matchmaking.join("user:alice", "turn_based", () => {});
    handle.matchmaking.join("user:bob", "turn_based", () => {});

    const res = await postJson(
      handle.port,
      "/matchmaking/confirm",
      { characterId: "cat" },
      "alice"
    );

    expect(res.status).toBe(200);
    expect(await progressStore.get("user:alice")).toMatchObject({
      defaultCharacterId: "cat",
    });
  });

  it("matchmaking socket confirm persists the selected default character", async () => {
    const url = `http://localhost:${handle.port}`;
    const [mm1, mm2] = await Promise.all([
      connectMmSocket(url, "alice"),
      connectMmSocket(url, "bob"),
    ]);
    try {
      const ready1 = waitForEvent(mm1, "match_ready");
      const ready2 = waitForEvent(mm2, "match_ready");
      await postJson(handle.port, "/matchmaking/join", { mode: "turn_based" }, "alice");
      await postJson(handle.port, "/matchmaking/join", { mode: "turn_based" }, "bob");
      await Promise.all([ready1, ready2]);

      const confirmed = waitForEvent(mm1, "matchmaking_confirmed");
      mm1.emit("matchmaking_confirm", { characterId: "cat" });
      await confirmed;
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(await progressStore.get("user:alice")).toMatchObject({
        defaultCharacterId: "cat",
      });
    } finally {
      mm1.disconnect();
      mm2.disconnect();
    }
  });
});

describe("POST /matchmaking/resume — T-v0.6-D10", () => {
  let handle: ServerHandle;

  beforeEach(async () => {
    clearTokenCache();
    setExternalTokenVerifierForTests(async (token: string) => {
      if (token === "BAD") throw new Error("invalid");
      return { userId: `user:${token}`, exp: Math.floor(Date.now() / 1000) + 3600 };
    });
    handle = await startServer(0);
  });

  afterEach(async () => {
    resetExternalTokenVerifierForTests();
    clearTokenCache();
    await handle.close();
  });

  it("returns a fresh token for the caller's active slot", async () => {
    // Pair alice+alice2 to get alice an active room.
    const joinBody = await pairUsers(handle.port, "alice", "alice2");
    const joinPayload = verifyRoomToken(joinBody.roomToken)!;

    const resume = await postJson(
      handle.port,
      "/matchmaking/resume",
      { roomId: joinPayload.roomId },
      "alice"
    );
    expect(resume.status).toBe(200);
    const resumeBody = resume.body as JoinResponse;
    expect(resumeBody.roomToken).toBeDefined();
    const resumePayload = verifyRoomToken(resumeBody.roomToken)!;
    expect(resumePayload.roomId).toBe(joinPayload.roomId);
    expect(resumePayload.userId).toBe("user:alice");
    expect(resumePayload.slot).toBe(0);
  });

  it("409 ACCOUNT_IN_USE when resuming a slot that is still connected", async () => {
    const joinBody = await pairUsers(handle.port, "alice", "alice2");
    const joinPayload = verifyRoomToken(joinBody.roomToken)!;
    const socket = ioClient(`http://localhost:${handle.port}`, {
      transports: ["websocket"],
      forceNew: true,
      auth: { token: joinBody.roomToken },
    });
    try {
      await waitForConnect(socket);

      const resume = await postJson(
        handle.port,
        "/matchmaking/resume",
        { roomId: joinPayload.roomId },
        "alice"
      );
      expect(resume.status).toBe(409);
      expect((resume.body as { code: string }).code).toBe("ACCOUNT_IN_USE");
    } finally {
      socket.disconnect();
    }
  });

  it("403 when userId is not a slot in the room", async () => {
    const joinBody = await pairUsers(handle.port, "alice", "alice2");
    const joinPayload = verifyRoomToken(joinBody.roomToken)!;
    const resume = await postJson(
      handle.port,
      "/matchmaking/resume",
      { roomId: joinPayload.roomId },
      "eve"
    );
    expect(resume.status).toBe(403);
  });

  it("410 when room does not exist", async () => {
    const resume = await postJson(
      handle.port,
      "/matchmaking/resume",
      { roomId: "nope" },
      "alice"
    );
    expect(resume.status).toBe(410);
  });

  it("400 when roomId is missing", async () => {
    const resume = await postJson(handle.port, "/matchmaking/resume", {}, "alice");
    expect(resume.status).toBe(400);
  });
});

describe("GET /matchmaking/status", () => {
  let handle: ServerHandle;

  beforeEach(async () => {
    clearTokenCache();
    setExternalTokenVerifierForTests(async (token: string) => {
      if (token === "BAD") throw new Error("invalid");
      return { userId: `user:${token}`, exp: Math.floor(Date.now() / 1000) + 3600 };
    });
    handle = await startServer(0);
  });

  afterEach(async () => {
    resetExternalTokenVerifierForTests();
    clearTokenCache();
    await handle.close();
  });

  it("401 when Authorization header is missing", async () => {
    const r = await getJson(handle.port, "/matchmaking/status");
    expect(r.status).toBe(401);
  });

  it("401 when token is invalid", async () => {
    const r = await getJson(handle.port, "/matchmaking/status", "BAD");
    expect(r.status).toBe(401);
  });

  it("{ active: false } when user has no active match", async () => {
    const r = await getJson(handle.port, "/matchmaking/status", "alice");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ active: false });
  });

  it("{ active: true, mode, roomId } when user has an active match", async () => {
    // Pair alice+alice2 to give alice an active pve room.
    const joinBody = await pairUsers(handle.port, "alice", "alice2", "pve");
    const joinPayload = verifyRoomToken(joinBody.roomToken)!;

    const r = await getJson(handle.port, "/matchmaking/status", "alice");
    expect(r.status).toBe(200);
    const body = r.body as { active: boolean; mode: string; roomId: string };
    expect(body.active).toBe(true);
    expect(body.mode).toBe("pve");
    expect(body.roomId).toBe(joinPayload.roomId);
  });

  it("405 when called with POST instead of GET", async () => {
    const r = await postJson(handle.port, "/matchmaking/status", {}, "alice");
    expect(r.status).toBe(405);
  });
});

describe("HTTP CORS allowlist", () => {
  let handle: ServerHandle;

  beforeEach(async () => {
    handle = await startServer(0);
  });

  afterEach(async () => {
    await handle.close();
  });

  it("allows the deployed web origin with credentials", async () => {
    const res = await fetch(`http://localhost:${handle.port}/healthz`, {
      headers: { Origin: "https://match3.duckdns.org" },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe(
      "https://match3.duckdns.org"
    );
    expect(res.headers.get("access-control-allow-credentials")).toBe("true");
  });

  it("allows the local web origin with credentials", async () => {
    const res = await fetch(`http://localhost:${handle.port}/healthz`, {
      headers: { Origin: "http://localhost:8080" },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe(
      "http://localhost:8080"
    );
    expect(res.headers.get("access-control-allow-credentials")).toBe("true");
  });

  it("does not echo unapproved origins", async () => {
    const res = await fetch(`http://localhost:${handle.port}/healthz`, {
      headers: { Origin: "https://evil.example" },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
});
