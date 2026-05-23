export const FORFEIT_LOG_TOKEN = "forfet";

export function encodeBoardCoord(row: number, col: number): string {
  return `${columnLabel(col)}${row + 1}`;
}

export function encodeBoardMove(
  r1: number,
  c1: number,
  r2: number,
  c2: number
): string {
  return `${encodeBoardCoord(r1, c1)}${encodeBoardCoord(r2, c2)}`;
}

export function encodeSkillAction(
  skillId: string,
  targetRow?: number,
  targetCol?: number
): string {
  const target =
    targetRow == null || targetCol == null
      ? ""
      : encodeBoardCoord(targetRow, targetCol);
  return `${sanitizeActionToken(skillId)}(${target})`;
}

export function appendTimedAction(
  entries: string[],
  lastActionAt: number,
  now: number,
  action: string
): number {
  const deltaMs = Math.max(0, Math.round(now - lastActionAt));
  entries.push(`${deltaMs}:${sanitizeActionToken(action)}`);
  return now;
}

function columnLabel(col: number): string {
  let n = col + 1;
  let label = "";
  while (n > 0) {
    n -= 1;
    label = String.fromCharCode(97 + (n % 26)) + label;
    n = Math.floor(n / 26);
  }
  return label || "a";
}

function sanitizeActionToken(value: string): string {
  return value.replace(/[,:\s]/g, "_");
}
