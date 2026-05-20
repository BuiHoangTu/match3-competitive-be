// T-v0.9-S01 — Skill socket handler
//
// Validates the incoming socket event and delegates to SocketBridge.handleSkill.
// Follows the same validation pattern as move.ts.

import type { Socket } from "socket.io";
import type { ServerContext } from "../context";
import { checkTokenExpiry } from "../AuthMiddleware";
import { logEvent } from "../logger";

export function registerSkillHandler(
  socket: Socket,
  ctx: ServerContext
): void {
  socket.on(
    "skill",
    async (data: { roomId: string; skillId: string; targetRow?: number; targetCol?: number }) => {
      // T-v0.6-D06: re-check token expiry on every skill event.
      if (!(await checkTokenExpiry(socket))) return;

      if (!data || typeof data !== "object") {
        socket.emit("skill_rejected", { reason: "invalid_payload" });
        return;
      }

      const { roomId, skillId, targetRow, targetCol } = data;

      if (!roomId) {
        socket.emit("skill_rejected", { reason: "room_not_found" });
        return;
      }

      if (!skillId) {
        socket.emit("skill_rejected", { reason: "missing_skill_id" });
        return;
      }

      const room = ctx.roomManager.getRoom(roomId);
      if (!room) {
        socket.emit("skill_rejected", { reason: "room_not_found" });
        logEvent("skill_rejected", { matchId: roomId, playerId: socket.id, reason: "room_not_found" });
        return;
      }

      if (room.gameMode !== "turn_based") {
        socket.emit("skill_rejected", {
          reason: "skills only available in turn_based mode",
        });
        return;
      }

      if (!room.players.includes(socket.id)) {
        socket.emit("skill_rejected", { reason: "not_in_room" });
        logEvent("skill_rejected", { matchId: roomId, playerId: socket.id, reason: "not_in_room" });
        return;
      }

      ctx.socketBridge.handleSkill(socket, {
        roomId,
        skillId,
        targetRow,
        targetCol,
      });
    }
  );
}
