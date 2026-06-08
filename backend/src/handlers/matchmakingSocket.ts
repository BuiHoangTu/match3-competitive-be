// Matchmaking socket handler
//
// Handles lightweight socket connections for matchmaking notifications.
// Authenticates with session token (not room token).
// Emits match_ready when pairing completes, handles confirm/cancel events.

import type { Socket, Server, Namespace } from "socket.io";
import { verifyToken, AuthError } from "../AuthMiddleware";
import type { MatchmakingService } from "../MatchmakingService";
import type { RoomManager } from "../RoomManager";
import type { PersistenceAdapter } from "../persistence/PersistenceAdapter";

export interface MatchmakingSocketDeps {
  matchmaking: MatchmakingService;
  roomManager: RoomManager;
  persistence: PersistenceAdapter;
  /** Shared registry: userId → emit function. Populated here, read by HTTP handler. */
  matchSocketRegistry: Map<string, { emit: (event: string, data: unknown) => void }>;
}

/**
 * Register matchmaking socket handlers on the /matchmaking namespace.
 * If no namespace is used, call this on the main io instance.
 */
export function registerMatchmakingSocketHandlers(
  io: Server | Namespace,
  deps: MatchmakingSocketDeps
): void {
  // Middleware: authenticate with session token from handshake auth.
  io.use(async (socket, next) => {
    const token = socket.handshake.auth?.token as string | undefined;
    try {
      const verified = await verifyToken(token);
      socket.data.userId = verified.userId;
      next();
    } catch (err) {
      if (err instanceof AuthError) {
        next(new Error(`${err.code}:${err.message}`));
      } else {
        next(new Error("AUTH_FAILED:Invalid token"));
      }
    }
  });

  io.on("connection", (socket: Socket) => {
    const userId: string = socket.data.userId;

    // Register this socket for match_ready notifications.
    deps.matchSocketRegistry.set(userId, {
      emit: (event: string, data: unknown) => socket.emit(event, data),
    });

    // ── matchmaking_confirm ──────────────────────────────────────────────
    socket.on("matchmaking_confirm", (data: unknown) => {
      const characterId =
        data && typeof data === "object" && typeof (data as Record<string, unknown>).characterId === "string"
          ? (data as Record<string, unknown>).characterId as string
          : undefined;

      if (!characterId) {
        socket.emit("matchmaking_error", { reason: "missing_character_id" });
        return;
      }

      const result = deps.matchmaking.confirm(userId, characterId);
      if ("error" in result) {
        socket.emit("matchmaking_error", { reason: result.error });
        return;
      }

      void deps.persistence.userProgressStore
        .setDefaultCharacter(userId, characterId)
        .catch((err: unknown) => {
          console.error(
            "[user_progress] set default failed:",
            (err as Error).message
          );
        });

      socket.emit("matchmaking_confirmed", {
        roomToken: result.roomToken,
        expiresAt: result.expiresAt,
        roomId: result.roomId,
        mode: result.mode,
        opponent: result.opponent,
        slot: result.slot,
      });
    });

    // ── matchmaking_cancel ───────────────────────────────────────────────
    socket.on("matchmaking_cancel", () => {
      deps.matchmaking.cancel(userId);
      socket.emit("matchmaking_cancelled");
    });

    // ── disconnect ───────────────────────────────────────────────────────
    socket.on("disconnect", () => {
      // Clean up registry. Don't cancel matchmaking — user might reconnect.
      // Matchmaking has its own timeout (bot fallback).
      deps.matchSocketRegistry.delete(userId);
    });
  });
}
