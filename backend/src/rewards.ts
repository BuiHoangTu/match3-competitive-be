import type { MatchOutcome } from "./persistence/MatchHistoryStore";

export interface MatchReward {
  xpDelta: number;
  coinsDelta: number;
}

const BASE_XP = 10;
const BASE_COINS = 5;
const WIN_BONUS_XP = 10;
const WIN_BONUS_COINS = 5;

export function rewardForMatchSlot(
  outcome: MatchOutcome,
  slot: 0 | 1
): MatchReward {
  const slotWon =
    (slot === 0 && outcome === "P1_WIN") ||
    (slot === 1 && outcome === "P2_WIN");
  return {
    xpDelta: BASE_XP + (slotWon ? WIN_BONUS_XP : 0),
    coinsDelta: BASE_COINS + (slotWon ? WIN_BONUS_COINS : 0),
  };
}
