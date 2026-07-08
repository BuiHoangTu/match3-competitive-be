/**
 * SocketBridge — subscribes to MatchEngineService events and rebroadcasts
 * them as Socket.IO events to the correct rooms/sockets.
 *
 * Also exposes `handleMove` and `handleForfeit` so the socket handlers can
 * route turn_based events here instead of doing the work inline.
 *
 * Fan-out on match_ended (recordMatchEnd + roomCleanup + scheduleRoomClose +
 * rejoinManager.cleanupRoom) is centralised here for turn_based rooms so the
 * individual handlers no longer call recordMatchEnd directly.
 */

import type { Server, Socket } from "socket.io";
import type { ServerContext } from "../context";
import type { MatchEngineService, PlayerState } from "./MatchEngineService";
import { computeOutcome, recordMatchEnd, roomCleanup } from "../matchEnd";
import { logErrorEvent, logEvent } from "../logger";
import { BOT_ID, BOT_USER_ID } from "../constants";
import { rewardForMatchSlot } from "../rewards";
import type { MatchOutcome } from "../persistence/MatchHistoryStore";

function flattenGrid(grid: number[][]): number[] {
  return grid.flatMap((row) => row);
}

export class SocketBridge {
  constructor(
    private io: Server,
    private ctx: ServerContext,
    private service: MatchEngineService
  ) {
    this._subscribeToServiceEvents();
  }

  // ── Socket-event entry points (called from handlers) ──────────────────────

  /**
   * Route a "move" socket event for a turn_based room through the judge.
   * Returns true if the event was handled (caller should not also run the
   * relay path).
   */
  handleMove(
    socket: Socket,
    data: { roomId: string; r1: number; c1: number; r2: number; c2: number }
  ): boolean {
    if (!this.service.hasRoom(data.roomId)) return false;
    const serverReceivedAt = Date.now();
    logEvent("move_submitted", {
      matchId: data.roomId,
      playerId: socket.id,
      r1: data.r1,
      c1: data.c1,
      r2: data.r2,
      c2: data.c2,
    });
    this.service.submitMove(
      data.roomId,
      socket.id,
      data.r1,
      data.c1,
      data.r2,
      data.c2,
      serverReceivedAt
    );
    return true;
  }

  /**
   * Submit a bot move through the same turn_based judge path as a human move.
   */
  handleBotMove(
    roomId: string,
    move: { r1: number; c1: number; r2: number; c2: number }
  ): boolean {
    if (!this.service.hasRoom(roomId)) return false;
    const serverReceivedAt = Date.now();
    logEvent("move_submitted", {
      matchId: roomId,
      playerId: BOT_ID,
      r1: move.r1,
      c1: move.c1,
      r2: move.r2,
      c2: move.c2,
    });
    this.service.submitMove(
      roomId,
      BOT_ID,
      move.r1,
      move.c1,
      move.r2,
      move.c2,
      serverReceivedAt
    );
    return true;
  }

  /**
   * Route a "forfeit" socket event for a turn_based room through the judge.
   * Returns true if handled.
   */
  handleForfeit(socket: Socket): boolean {
    const room = this.ctx.roomManager.getRoomByPlayer(socket.id);
    if (!room || room.status === "over") return false;
    if (!this.service.hasRoom(room.id)) return false;

    // Mark the room over immediately so a racing disconnect doesn't double-fire.
    room.status = "over";

    logEvent("match_ended", {
      matchId: room.id,
      reason: "forfeit",
      playerId: socket.id,
    });

    this.service.forfeit(room.id, socket.id);
    return true;
  }

  /**
   * Accepts a socket.io "skill" event and delegates to
   * MatchEngineService.submitSkill for validation and resolution.
   */
  handleSkill(
    socket: Socket,
    data: { roomId: string; skillId: string; targetRow?: number; targetCol?: number }
  ): void {
    this.service.submitSkill(
      data.roomId,
      socket.id,
      data.skillId,
      data.targetRow,
      data.targetCol
    );
  }

  handleFullBoardRequest(
    socket: Socket,
    data: {
      roomId?: string;
      reason?: string;
      clientBoardVersion?: number;
      clientBoardHash?: string;
      computedBoardHash?: string;
    }
  ): void {
    const fallbackRoom = this.ctx.roomManager.getRoomByPlayer(socket.id);
    const roomId = typeof data.roomId === "string" && data.roomId.length > 0
      ? data.roomId
      : fallbackRoom?.id;
    const room = roomId ? this.ctx.roomManager.getRoom(roomId) : null;

    if (!roomId || !room || !room.players.includes(socket.id)) {
      logErrorEvent("board_desync", {
        matchId: roomId,
        playerId: socket.id,
        reason: "invalid_full_board_request",
        requestedReason: data.reason,
      });
      socket.emit("error", "full_board_unavailable");
      return;
    }

    const snapshot = this.service.getSnapshot(roomId);
    if (!snapshot) {
      logErrorEvent("board_desync", {
        matchId: roomId,
        playerId: socket.id,
        reason: "snapshot_unavailable",
        requestedReason: data.reason,
        clientBoardVersion: data.clientBoardVersion,
        clientBoardHash: data.clientBoardHash,
        computedBoardHash: data.computedBoardHash,
      });
      socket.emit("error", "full_board_unavailable");
      return;
    }

    logErrorEvent("board_desync", {
      matchId: roomId,
      playerId: socket.id,
      reason: data.reason ?? "client_desync",
      clientBoardVersion: data.clientBoardVersion,
      serverBoardVersion: snapshot.boardVersion,
      clientBoardHash: data.clientBoardHash,
      computedBoardHash: data.computedBoardHash,
    });

    socket.emit("board_replaced", {
      reason: "desync",
      boardVersion: snapshot.boardVersion,
      board: flattenGrid(snapshot.boardGrid),
      playerStates: snapshot.playerStates,
    });
  }

  /**
   * Called by connection.ts after match_found to start the judge for a
   * turn_based room.
   */
  startMatch(
    roomId: string,
    playerIds: [string, string],
    originalSeed: number,
    gameMode: string,
    characterIds?: { [playerId: string]: string }
  ): void {
    this.service.startMatch(roomId, playerIds, originalSeed, gameMode, characterIds);
  }

  replacePlayerId(roomId: string, oldPlayerId: string, newPlayerId: string): void {
    this.service.replacePlayerId(roomId, oldPlayerId, newPlayerId);
  }

  // ── Service-event subscribers ─────────────────────────────────────────────

  private _subscribeToServiceEvents(): void {
    // match_started — the service just initialised; nothing extra needed here
    // (match_found was already emitted by connection.ts).
    this.service.on("match_started", (_payload) => {
      // Intentionally empty: match_found is emitted by connection.ts before
      // startMatch is called. The event is available for future use.
    });

    this.service.on("move_resolved", (payload) => {
      // Keep the room's board state in sync so snapshot-rejoin (D02 path) and
      // existing handler code that reads from room.boardGrid still works.
      const room = this.ctx.roomManager.getRoom(payload.roomId);
      if (room) {
        if (payload.finalGrid) room.boardGrid = payload.finalGrid;
        if (payload.boardVersion != null) room.boardVersion = payload.boardVersion;
        if (payload.rngState != null) room.rngState = payload.rngState;
        if (payload.scores) room.scores = { ...payload.scores };
        room.activePlayer = payload.nextPlayerId;
      }

      const normalMoveInput =
        payload.type === "normal_move" && payload.actionInput.length === 4
          ? {
              c1: payload.actionInput[0]!,
              r1: payload.actionInput[1]!,
              c2: payload.actionInput[2]!,
              r2: payload.actionInput[3]!,
            }
          : null;
      const move = normalMoveInput
        ? {
            playerId: payload.playerId,
            r1: normalMoveInput.r1,
            c1: normalMoveInput.c1,
            r2: normalMoveInput.r2,
            c2: normalMoveInput.c2,
            timestamp: payload.serverReceivedAt,
          }
        : null;

      // Hot path: clients derive cascades locally from the accepted move and
      // this server-authored refill stream. The judge keeps cascade steps and
      // finalGrid private for validation, HP death, and snapshot rejoin.
      if (room) {
        this.io.to(payload.roomId).emit("move_resolved", {
          type: payload.type,
          skillId: payload.skillId,
          actionInput: payload.actionInput,
          boardVersion: payload.boardVersion,
          playerId: payload.playerId,
          nextPlayerId: payload.nextPlayerId,
          turnsRemaining: payload.turnsRemaining,
          serverReceivedAt: payload.serverReceivedAt,
          generatedTiles: payload.generatedTiles,
          playerStates: payload.playerStates,
          boardHash: payload.boardHash,
        });

        if (move) {
          for (const pid of room.players) {
            if (pid !== payload.playerId) this.io.to(pid).emit("opponent_move", move);
          }
        }

        // Schedule bot turn if the bot is now active (covers both normal
        // moves and skills that leave the bot as active player).
        if (payload.nextPlayerId === BOT_ID) {
          this.ctx.botManager.scheduleTurnBasedBotTurn(payload.roomId, (botMove) => {
            this.handleBotMove(payload.roomId, botMove);
          });
        }
      }

      // Keep move list for debug/idle tracking (normal moves only).
      if (move) {
        this.ctx.roomManager.addMove(payload.roomId, move);
      }
    });

    this.service.on("move_rejected", (payload) => {
      const { roomId, playerId, reason } = payload;
      const socket = this.io.sockets.sockets.get(playerId);
      if (socket) {
        socket.emit("move_rejected", { reason });
      }
      logEvent("move_rejected", { matchId: roomId, playerId, reason });
    });

    this.service.on("swap_fizzled", (payload) => {
      this.io.to(payload.roomId).emit("swap_fizzled", {
        playerId: payload.playerId,
        r1: payload.r1,
        c1: payload.c1,
        r2: payload.r2,
        c2: payload.c2,
        playerStates: payload.playerStates,
      });
    });

    this.service.on("level_up", (payload) => {
      this.io.to(payload.roomId).emit("level_up", {
        playerId: payload.playerId,
        newLevel: payload.newLevel,
        playerStates: payload.playerStates,
      });
    });

    // Kept for backward compatibility with older clients. New clients should
    // prefer move_resolved.nextPlayerId. Bot scheduling now lives in the
    // move_resolved handler.
    this.service.on("turn_changed", (payload) => {
      const { roomId, activePlayer, playerStates, serverReceivedAt } = payload;
      const room = this.ctx.roomManager.getRoom(roomId);
      if (room) room.activePlayer = activePlayer;
      this.io.to(roomId).emit("turn_changed", {
        activePlayerId: activePlayer,
        playerStates,
        serverReceivedAt,
      });
    });

    this.service.on("board_replaced", (payload) => {
      const room = this.ctx.roomManager.getRoom(payload.roomId);
      if (room) {
        room.boardGrid = payload.boardGrid;
        room.boardVersion = payload.boardVersion;
        room.rngState = payload.rngState;
      }

      this.io.to(payload.roomId).emit("board_replaced", {
        reason: payload.reason,
        boardVersion: payload.boardVersion,
        board: payload.board,
        playerStates: payload.playerStates,
      });
    });

    this.service.on("match_ended", (payload) => {
      const {
        roomId,
        loserId,
        loserReason,
        scores,
        durationMs,
        playerStates,
        moveLog,
        originalSeed,
      } = payload;

      const room = this.ctx.roomManager.getRoom(roomId);
      if (!room) return;

      // Prevent double-fire (forfeit handler already set room.status = "over").
      if (room.status === "over") {
        // Still need to clean up if not already done.
        // roomCleanup is idempotent.
      }
      room.status = "over";

      // game_over wire event — emit loserId + loserReason (new fields).
      // loserTimeUp retained as deprecated for backward compat with clients not
      // yet migrated.
      this.io.to(roomId).emit("game_over", {
        loserId: loserId ?? undefined,
        loserReason: loserReason ?? undefined,
        playerStates,
      });

      // Compute outcome for persistence.
      const p1 = room.players[0];
      const p2 = room.players[1];
      const p1Score = p1 ? (scores[p1] ?? 0) : 0;
      const p2Score = p2 ? (scores[p2] ?? 0) : 0;
      const outcome = computeOutcome(room, p1Score, p2Score, loserId ?? undefined);

      void recordMatchEnd(
        this.ctx,
        roomId,
        { ...room, scores },
        p1Score,
        p2Score,
        outcome,
        moveLog,
        originalSeed
      );

      void this._awardMatchRewards(roomId, room, outcome);

      roomCleanup(this.ctx, roomId);
      // Remove the judge state (the service already deleted it internally,
      // but cleanup() is idempotent).
      this.service.cleanup(roomId);
      this.ctx.timerManager.scheduleRoomClose(roomId);
      this.ctx.rejoinManager.cleanupRoom(roomId);

      const endReason =
        loserReason === "hp"
          ? "hp"
          : loserId
            ? "time_up_or_forfeit"
            : "score";

      logEvent("match_ended", {
        matchId: roomId,
        reason: endReason,
        loserId: loserId ?? undefined,
        loserReason: loserReason ?? undefined,
        durationMs,
      });
    });

    this.service.on("skill_rejected", (payload) => {
      const socket = this.io.sockets.sockets.get(payload.playerId);
      if (socket) {
        socket.emit("skill_rejected", { reason: payload.reason });
      }
    });
  }

  private async _awardMatchRewards(
    roomId: string,
    room: { players: string[]; userIds: [string, string] },
    outcome: MatchOutcome
  ): Promise<void> {
    for (let slot = 0; slot < room.userIds.length; slot++) {
      const userId = room.userIds[slot];
      const playerId = room.players[slot];
      if (!userId || userId === BOT_USER_ID || !playerId || playerId === BOT_ID) {
        continue;
      }
      const reward = rewardForMatchSlot(outcome, slot as 0 | 1);
      try {
        const result = await this.ctx.persistence.userRewardsStore.awardReward({
          userId,
          idempotencyKey: `match:${roomId}:reward:${userId}`,
          source: "match_complete",
          ...reward,
        });
        this.io.to(playerId).emit("xp_awarded", {
          playerId,
          xpDelta: result.xpDelta,
          coinsDelta: result.coinsDelta,
          newXp: result.xp,
          newLevel: result.level,
          expToNext: result.expToNext,
          coins: result.coins,
        });
      } catch (err) {
        console.error(
          `[user_rewards] match reward failed for ${playerId}:`,
          (err as Error).message
        );
      }
    }
  }

  /**
   * Return the current playerStates for a room (for snapshot rejoin).
   * Returns null if the room is not managed by the judge.
   */
  getPlayerStates(roomId: string): { [playerId: string]: PlayerState } | null {
    const snapshot = this.service.getSnapshot(roomId);
    return snapshot ? snapshot.playerStates : null;
  }
}
