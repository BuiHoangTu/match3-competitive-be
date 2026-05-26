import type { RoomManager, Room } from "./RoomManager";
import type { BotManager } from "./BotManager";
import { sign as signRoomToken } from "./RoomTokenSigner";
import { BOT_USER_ID, BOT_WAIT_MS, ROOM_TOKEN_TTL_MS } from "./constants";
import { DEFAULT_CHARACTER_ID, getCharacter } from "./character/registry";

export type MatchmakingMode = "turn_based" | "pve";

export interface MatchmakingResult {
  roomToken: string;
  expiresAt: number;
  roomId: string;
  slot: 0 | 1;
  mode: MatchmakingMode;
  opponent: { userId: string } | null;
}

/** Info emitted to the client when pairing succeeds (before character confirm). */
export interface PairedInfo {
  mode: MatchmakingMode;
  opponent: { userId: string } | null;
}

/** Stored after pairing, before character confirmation. */
interface PairedUser {
  room: Room;
  slot: 0 | 1;
  mode: MatchmakingMode;
  opponent: { userId: string } | null;
}

interface Pending {
  userId: string;
  mode: MatchmakingMode;
  onPaired: (info: PairedInfo) => void;
  botTimer: ReturnType<typeof setTimeout> | null;
}

export class MatchmakingService {
  private waiting: Map<MatchmakingMode, Pending[]> = new Map();
  /** userId → paired room info, awaiting character confirmation. */
  private paired: Map<string, PairedUser> = new Map();

  constructor(
    private roomManager: RoomManager,
    private botManager: BotManager | null = null,
    private botWaitMs: number = BOT_WAIT_MS,
    private roomTokenTtlMs: number = ROOM_TOKEN_TTL_MS
  ) {}

  /**
   * Enqueue a matchmaking request. Calls onPaired when paired.
   * Non-blocking: returns immediately.
   *
   * The onPaired callback receives PairedInfo (opponent + mode) but NOT a
   * room token — the token is issued later via confirm().
   *
   * Throws ALREADY_QUEUED if already pending or paired.
   */
  join(
    userId: string,
    mode: MatchmakingMode,
    onPaired: (info: PairedInfo) => void
  ): void {
    for (const q of this.waiting.values()) {
      if (q.some((p) => p.userId === userId)) {
        throw new Error("ALREADY_QUEUED");
      }
    }
    if (this.paired.has(userId)) {
      throw new Error("ALREADY_QUEUED");
    }

    const queue = this.waiting.get(mode) ?? [];
    const partner = queue.shift();
    if (partner) {
      if (partner.botTimer) clearTimeout(partner.botTimer);
      this.waiting.set(mode, queue);
      this._pairPlayers(partner.userId, partner.onPaired, userId, onPaired, mode);
      return;
    }

    const pending: Pending = { userId, mode, onPaired, botTimer: null };
    queue.push(pending);
    this.waiting.set(mode, queue);

    pending.botTimer = setTimeout(() => {
      const currentQueue = this.waiting.get(mode) ?? [];
      const idx = currentQueue.indexOf(pending);
      if (idx === -1) return;
      currentQueue.splice(idx, 1);
      this.waiting.set(mode, currentQueue);
      this._pairWithBot(userId, onPaired, mode);
    }, this.botWaitMs);
  }

  /**
   * Confirm character selection and issue a room token.
   * Called after the client picks a character (or auto-selects on timeout).
   */
  confirm(
    userId: string,
    characterId: string
  ): MatchmakingResult | { error: "not_paired" | "unknown_character" } {
    const info = this.paired.get(userId);
    if (!info) return { error: "not_paired" };

    try {
      getCharacter(characterId);
    } catch {
      return { error: "unknown_character" };
    }

    this.paired.delete(userId);
    info.room.characterIds ??= [DEFAULT_CHARACTER_ID, DEFAULT_CHARACTER_ID];
    info.room.characterIds[info.slot] = characterId;

    return this._signForSlot(info.room, info.slot, info.mode, info.opponent);
  }

  /**
   * Remove any pending matchmaking request for a userId.
   */
  cancel(userId: string): boolean {
    for (const [mode, queue] of this.waiting) {
      const idx = queue.findIndex((p) => p.userId === userId);
      if (idx === -1) continue;
      const [pending] = queue.splice(idx, 1);
      if (pending.botTimer) clearTimeout(pending.botTimer);
      this.waiting.set(mode, queue);
      return true;
    }
    if (this.paired.has(userId)) {
      this.paired.delete(userId);
      return true;
    }
    return false;
  }

  /**
   * Issue a fresh room token for an existing room slot.
   * Used by the resume endpoint (T-v0.6-D10).
   */
  resume(
    userId: string,
    roomId: string
  ): MatchmakingResult | { error: "not_found" | "forbidden" | "closed" } {
    const room = this.roomManager.getRoom(roomId);
    if (!room) return { error: "not_found" };
    if (room.status !== "active") return { error: "closed" };
    const slot = room.userIds[0] === userId ? 0 : room.userIds[1] === userId ? 1 : -1;
    if (slot === -1) return { error: "forbidden" };
    const opponentSlot = slot === 0 ? 1 : 0;
    const opponentUserId = room.userIds[opponentSlot];
    return this._signForSlot(
      room,
      slot as 0 | 1,
      room.gameMode,
      opponentUserId ? { userId: opponentUserId } : null
    );
  }

  isQueued(userId: string): boolean {
    for (const q of this.waiting.values()) {
      if (q.some((p) => p.userId === userId)) return true;
    }
    return this.paired.has(userId);
  }

  waitingCount(mode: MatchmakingMode): number {
    return (this.waiting.get(mode) ?? []).length;
  }

  shutdown(): void {
    for (const queue of this.waiting.values()) {
      for (const pending of queue) {
        if (pending.botTimer) clearTimeout(pending.botTimer);
      }
    }
    this.waiting.clear();
    this.paired.clear();
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Internal helpers
  // ───────────────────────────────────────────────────────────────────────────

  private _pairPlayers(
    userId0: string,
    onPaired0: (info: PairedInfo) => void,
    userId1: string,
    onPaired1: (info: PairedInfo) => void,
    mode: MatchmakingMode
  ): void {
    const roomMode = mode === "turn_based" ? "turn_based" : "pve";
    const room = this.roomManager.createRoomForMatch(userId0, userId1, roomMode);

    this.paired.set(userId0, { room, slot: 0, mode, opponent: { userId: userId1 } });
    this.paired.set(userId1, { room, slot: 1, mode, opponent: { userId: userId0 } });

    onPaired0({ mode, opponent: { userId: userId1 } });
    onPaired1({ mode, opponent: { userId: userId0 } });
  }

  private _pairWithBot(
    userId: string,
    onPaired: (info: PairedInfo) => void,
    mode: MatchmakingMode
  ): void {
    const room = this.roomManager.createRoomForMatch(userId, BOT_USER_ID, mode);
    if (this.botManager && room.gameMode === "pve") this.botManager.setup(room.id);

    this.paired.set(userId, { room, slot: 0, mode, opponent: { userId: BOT_USER_ID } });

    onPaired({ mode, opponent: { userId: BOT_USER_ID } });
  }

  private _signForSlot(
    room: Room,
    slot: 0 | 1,
    mode: MatchmakingMode,
    opponent: { userId: string } | null
  ): MatchmakingResult {
    const userId = room.userIds[slot];
    const now = Date.now();
    const roomToken = signRoomToken({
      roomId: room.id,
      userId,
      slot,
      ttlMs: this.roomTokenTtlMs,
      now,
    });
    return {
      roomToken,
      expiresAt: now + this.roomTokenTtlMs,
      roomId: room.id,
      slot,
      mode,
      opponent,
    };
  }
}
