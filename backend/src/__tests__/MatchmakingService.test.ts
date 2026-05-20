import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RoomManager } from "../RoomManager";
import { MatchmakingService, type PairedInfo } from "../MatchmakingService";
import { verify as verifyRoomToken } from "../RoomTokenSigner";

/** Helper: join and collect the PairedInfo via callback. */
function joinAndCollect(
  svc: MatchmakingService,
  userId: string,
  mode: "turn_based" | "pve"
): { info: PairedInfo | null; promise: Promise<PairedInfo> } {
  let info: PairedInfo | null = null;
  let resolve!: (info: PairedInfo) => void;
  const promise = new Promise<PairedInfo>((r) => (resolve = r));
  svc.join(userId, mode, (i) => {
    info = i;
    resolve(i);
  });
  return { info, promise };
}

describe("MatchmakingService (T-v0.6-D09, D10)", () => {
  let rm: RoomManager;
  let svc: MatchmakingService;

  beforeEach(() => {
    rm = new RoomManager();
    // Short bot wait for tests (50 ms).
    svc = new MatchmakingService(rm, null, 50, 60_000);
  });

  afterEach(() => {
    svc.shutdown();
  });

  it("pairs two concurrent requests for the same mode", async () => {
    const p1 = joinAndCollect(svc, "alice", "turn_based");
    const p2 = joinAndCollect(svc, "bob", "turn_based");

    const [i1, i2] = await Promise.all([p1.promise, p2.promise]);
    expect(i1.opponent?.userId).toBe("bob");
    expect(i2.opponent?.userId).toBe("alice");

    // Confirm both to get room tokens.
    const r1 = svc.confirm("alice", "cat");
    const r2 = svc.confirm("bob", "cat");
    if ("error" in r1 || "error" in r2) throw new Error("expected success");

    expect(r1.roomId).toBe(r2.roomId);
    expect(r1.slot).toBe(0);
    expect(r2.slot).toBe(1);
    expect(r1.opponent?.userId).toBe("bob");
    expect(r2.opponent?.userId).toBe("alice");

    // Tokens verify and carry correct claims.
    const p1Payload = verifyRoomToken(r1.roomToken);
    const p2Payload = verifyRoomToken(r2.roomToken);
    expect(p1Payload).not.toBeNull();
    expect(p2Payload).not.toBeNull();
    expect(p1Payload!.userId).toBe("alice");
    expect(p1Payload!.slot).toBe(0);
    expect(p2Payload!.userId).toBe("bob");
    expect(p2Payload!.slot).toBe(1);
    expect(p1Payload!.roomId).toBe(r1.roomId);
  });

  it("falls back to a turn_based bot match after BOT_WAIT_MS", async () => {
    const { promise } = joinAndCollect(svc, "alice", "turn_based");
    await promise;

    const result = svc.confirm("alice", "cat");
    if ("error" in result) throw new Error("expected success");

    expect(result.mode).toBe("turn_based");
    expect(result.opponent?.userId).toBe("bot:default");
    expect(result.slot).toBe(0);
    const room = rm.getRoom(result.roomId);
    expect(room).not.toBeNull();
    expect(room!.gameMode).toBe("turn_based");
    expect(room!.userIds[0]).toBe("alice");
    expect(room!.userIds[1]).toBe("bot:default");
    expect(room!.boardGrid).toBeDefined();
  });

  it("falls back to bot match for pve after BOT_WAIT_MS", async () => {
    const { promise } = joinAndCollect(svc, "alice", "pve");
    await promise;

    const result = svc.confirm("alice", "cat");
    if ("error" in result) throw new Error("expected success");

    expect(result.mode).toBe("pve");
    expect(result.opponent?.userId).toBe("bot:default");
    expect(result.slot).toBe(0);
    const room = rm.getRoom(result.roomId);
    expect(room).not.toBeNull();
    expect(room!.userIds[0]).toBe("alice");
    expect(room!.userIds[1]).toBe("bot:default");
  });

  it("different modes do not pair with each other", async () => {
    const p1 = joinAndCollect(svc, "alice", "turn_based");
    const p2 = joinAndCollect(svc, "bob", "pve");
    await Promise.all([p1.promise, p2.promise]);

    const r1 = svc.confirm("alice", "cat");
    const r2 = svc.confirm("bob", "cat");
    if ("error" in r1 || "error" in r2) throw new Error("expected success");

    expect(r1.opponent?.userId).toBe("bot:default");
    expect(r2.opponent?.userId).toBe("bot:default");
    expect(r1.roomId).not.toBe(r2.roomId);
    expect(rm.getRoom(r1.roomId)!.gameMode).toBe("turn_based");
    expect(rm.getRoom(r2.roomId)!.gameMode).toBe("pve");
  });

  it("cancel removes a waiter before pairing", () => {
    svc.join("alice", "turn_based", () => {
      throw new Error("should not be called");
    });
    const ok = svc.cancel("alice");
    expect(ok).toBe(true);
    // The callback should never fire.
  });

  it("resume returns a fresh token for an existing slot", async () => {
    // Pair two users to get alice an active room.
    const p1 = joinAndCollect(svc, "alice", "pve");
    const p2 = joinAndCollect(svc, "bob", "pve");
    await Promise.all([p1.promise, p2.promise]);

    const result = svc.confirm("alice", "cat");
    if ("error" in result) throw new Error("expected success");

    const resumed = svc.resume("alice", result.roomId);
    if ("error" in resumed) throw new Error("expected success");
    expect(resumed.roomId).toBe(result.roomId);
    expect(resumed.slot).toBe(0);
    const payload = verifyRoomToken(resumed.roomToken);
    expect(payload).not.toBeNull();
    expect(payload!.userId).toBe("alice");
  });

  it("resume rejects a user who is not a slot in the room", async () => {
    const p1 = joinAndCollect(svc, "alice", "pve");
    const p2 = joinAndCollect(svc, "bob", "pve");
    await Promise.all([p1.promise, p2.promise]);

    const result = svc.confirm("alice", "cat");
    if ("error" in result) throw new Error("expected success");

    const resumed = svc.resume("eve", result.roomId);
    expect("error" in resumed).toBe(true);
    if ("error" in resumed) expect(resumed.error).toBe("forbidden");
  });

  it("resume returns not_found for unknown roomId", () => {
    const resumed = svc.resume("alice", "nope");
    if ("error" in resumed) expect(resumed.error).toBe("not_found");
    else throw new Error("expected error");
  });
});
