export type LifecycleEvent =
  | "match_created"
  | "player_joined"
  | "move_submitted"
  | "move_rejected"
  | "skill_submitted"
  | "skill_rejected"
  | "disconnect"
  | "rejoin"
  | "match_ended";

export type ErrorEvent = "board_desync";

export interface LogFields {
  matchId?: string;
  playerId?: string;
  reason?: string;
  [key: string]: unknown;
}

export function logEvent(event: LifecycleEvent, fields: LogFields = {}): void {
  const line = {
    ts: new Date().toISOString(),
    event,
    ...fields,
  };
  process.stdout.write(JSON.stringify(line) + "\n");
}

export function logErrorEvent(event: ErrorEvent, fields: LogFields = {}): void {
  const line = {
    ts: new Date().toISOString(),
    level: "error",
    event,
    ...fields,
  };
  process.stderr.write(JSON.stringify(line) + "\n");
}
