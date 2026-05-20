/**
 * Test helper for the new non-blocking matchmaking flow.
 *
 * Connects a matchmaking socket, joins via HTTP, waits for match_ready,
 * confirms character, and returns a game socket with the room token.
 */

import { io as ioClient, Socket as ClientSocket } from "socket.io-client";
import { signSession } from "../LocalSessionSigner";

export async function joinViaMatchmaking(
  url: string,
  userId: string,
  mode: "pve" | "turn_based" = "pve",
  characterId: string = "cat",
  timeoutMs: number = 8000,
  sessionToken?: string
): Promise<{ socket: ClientSocket; roomToken: string }> {
  const session = sessionToken ?? signSession({ userId }).token;

  // 1. Connect matchmaking socket.
  const mmSocket = ioClient(`${url}/matchmaking`, {
    transports: ["websocket"],
    forceNew: true,
    auth: { token: session },
  });

  await new Promise<void>((resolve, reject) => {
    mmSocket.on("connect", resolve);
    mmSocket.on("connect_error", (err) => reject(new Error(`mm connect failed: ${err.message}`)));
    setTimeout(() => reject(new Error("mm connect timeout")), timeoutMs);
  });

  // 2. Set up match_ready listener BEFORE the HTTP join to avoid race conditions.
  //    The server may emit match_ready before the HTTP response arrives.
  const matchReadyPromise = new Promise<void>((resolve, reject) => {
    mmSocket.on("match_ready", () => resolve());
    mmSocket.on("matchmaking_error", (data: unknown) => {
      reject(new Error(`matchmaking_error: ${JSON.stringify(data)}`));
    });
    setTimeout(() => reject(new Error("match_ready timeout")), timeoutMs);
  });

  // 3. POST /matchmaking/join (non-blocking).
  const res = await fetch(`${url}/matchmaking/join`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${session}`,
    },
    body: JSON.stringify({ mode, characterId }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`matchmaking/join failed: ${res.status} ${text}`);
  }

  // 4. Wait for match_ready.
  await matchReadyPromise;

  // 4. Confirm character.
  mmSocket.emit("matchmaking_confirm", { characterId });

  // 5. Wait for matchmaking_confirmed with room token.
  const { roomToken } = await new Promise<{ roomToken: string }>((resolve, reject) => {
    mmSocket.on("matchmaking_confirmed", (data: { roomToken: string }) => {
      resolve({ roomToken: data.roomToken });
    });
    setTimeout(() => reject(new Error("matchmaking_confirmed timeout")), timeoutMs);
  });

  // 6. Disconnect matchmaking socket.
  mmSocket.disconnect();

  // 7. Connect game socket with room token.
  const gameSocket = ioClient(url, {
    transports: ["websocket"],
    forceNew: true,
    auth: { token: roomToken },
  });

  return { socket: gameSocket, roomToken };
}
