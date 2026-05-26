/**
 * socket.on("request_full_board", ...) handler.
 *
 * Clients send this when local board replay detects a hash/desync problem.
 * The server logs it as an error signal and replies only to that socket with
 * the authoritative full board snapshot.
 */

import type { Socket } from "socket.io";
import type { ServerContext } from "../context";

export interface FullBoardRequestPayload {
  roomId?: string;
  reason?: string;
  clientBoardVersion?: number;
  clientBoardHash?: string;
  computedBoardHash?: string;
}

export function registerFullBoardHandler(socket: Socket, ctx: ServerContext): void {
  socket.on("request_full_board", (data: FullBoardRequestPayload = {}) => {
    ctx.socketBridge.handleFullBoardRequest(socket, data);
  });
}
