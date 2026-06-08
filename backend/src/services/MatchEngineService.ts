/**
 * MatchEngineService — the "judge" for turn_based rooms.
 *
 * Pure-ish service: no socket I/O, no console.log, no module-level setTimeout.
 * Owns all in-memory state for turn_based rooms and exposes typed events that
 * SocketBridge subscribes to and rebroadcasts over Socket.IO.
 *
 * Bot rooms always use gameMode "pve" (see MatchmakingService.createBotMatch);
 * the judge only handles human-vs-human turn_based rooms.
 *
 * Room board state (boardGrid, rngState, originalSeed, scores) is co-located
 * here in the service's private MatchState map rather than on the Room object.
 * The Room object in RoomManager continues to carry its own copy so that
 * handler code that reads from room.boardGrid / room.scores still works —
 * the service keeps them in sync after every move.
 */

import { TypedEmitter } from "../lib/TypedEmitter";
import { createHash } from "crypto";
import { createBoard, swapTiles } from "@match3/shared-js/engine/Board";
import { createStatefulRng } from "@match3/shared-js/engine/rng";
import {
  resolveBoardAnimated,
  findMatches,
  extraTurnsFromMatches,
  type AnimatedResolveStep,
} from "@match3/shared-js/engine/MatchEngine";
import {
  createDefaultStats,
  applyTileEffects,
  countTilesByType,
  tickStamina,
  isDead,
  levelUpIfReady,
  type PlayerStats,
} from "@match3/shared-js/engine/PlayerStats";
import { isValidMove, validateProducesMatch } from "../validator";
import { FIZZLE_STAMINA_MS } from "../constants";
import type {
  ResolvedStepWire,
  LoseReason,
} from "@match3/shared-js/protocol";
import { DEFAULT_CHARACTER_ID, getCharacter } from "../character/registry";
import {
  appendTimedAction,
  encodeBoardMove,
  encodeSkillAction,
  FORFEIT_LOG_TOKEN,
} from "../moveLog";

/** Number of distinct tile types (matches engine's NUM_SYMBOLS). */
const NUM_SYMBOLS = 5;

// ─── PlayerState (re-exported for SocketBridge / test imports) ───────────────

/** Wire-compatible alias for PlayerStats. Same shape — all fields shared. */
export type PlayerState = PlayerStats;

export function defaultPlayerState(characterId: string = DEFAULT_CHARACTER_ID): PlayerState {
  try {
    const character = getCharacter(characterId);
    return {
      health: character.baseMaxHealth,
      maxHealth: character.baseMaxHealth,
      stamina: character.baseMaxStamina,
      maxStamina: character.baseMaxStamina,
      mana: createDefaultStats().mana,
      maxMana: character.baseMaxMana,
      lv: 1,
      exp: 0,
      expToNext: createDefaultStats().expToNext,
      atk: character.baseAtk,
    };
  } catch {
    return createDefaultStats();
  }
}

export function defaultPlayerStateForXp(
  xp: number,
  characterId: string = DEFAULT_CHARACTER_ID
): PlayerState {
  const base = defaultPlayerState(characterId);
  return levelUpIfReady({ ...base, exp: Math.max(0, Math.floor(xp)) }).stats;
}

// ─── Event map ───────────────────────────────────────────────────────────────

export interface MatchEngineEvents extends Record<string, unknown> {
  match_started: {
    roomId: string;
    playerIds: [string, string];
    gameMode: string;
    snapshot: MatchSnapshot;
  };
  move_resolved: {
    roomId: string;
    type: "normal_move" | "skill";
    skillId: 0 | string;
    actionInput: number[];
    playerId: string;
    nextPlayerId: string;
    turnsRemaining: number;
    serverReceivedAt: number;
    boardVersion: number;
    steps?: ResolvedStepWire[];
    generatedTiles: number[];
    finalGrid: number[][];
    rngState: number;
    pointsEarned?: number;
    scores?: { [playerId: string]: number };
    playerStates: { [playerId: string]: PlayerState };
    boardHash: string;
  };
  move_rejected: {
    roomId: string;
    playerId: string;
    reason: "not_your_turn" | "out_of_bounds" | "non_adjacent";
  };
  swap_fizzled: {
    roomId: string;
    playerId: string;
    r1: number;
    c1: number;
    r2: number;
    c2: number;
    playerStates: { [playerId: string]: PlayerState };
  };
  level_up: {
    roomId: string;
    playerId: string;
    newLevel: number;
    playerStates: { [playerId: string]: PlayerState };
  };
  turn_changed: {
    roomId: string;
    activePlayer: string;
    serverReceivedAt: number;
    playerStates: { [playerId: string]: PlayerState };
  };
  board_replaced: {
    roomId: string;
    reason: "no_legal_moves";
    boardVersion: number;
    board: number[];
    boardGrid: number[][];
    rngState: number;
    playerStates: { [playerId: string]: PlayerState };
  };
  match_ended: {
    roomId: string;
    loserId: string | null;
    /** Why the loser lost. "time" = stamina zero, "hp" = health zero. */
    loserReason: LoseReason | null;
    outcome: "P1_WIN" | "P2_WIN" | "DRAW";
    scores: { [playerId: string]: number };
    durationMs: number;
    playerStates: { [playerId: string]: PlayerState };
    moveLog: string;
    originalSeed: number;
  };
  skill_rejected: {
    roomId: string;
    playerId: string;
    reason: string;
  };
}

export interface MatchSnapshot {
  boardGrid: number[][];
  boardVersion: number;
  rngState: number;
  originalSeed: number;
  scores: { [playerId: string]: number };
  activePlayer: string | null;
  playerStates: { [playerId: string]: PlayerState };
  characterIds: { [playerId: string]: string };
  extraTurnsRemaining: number;
}

// ─── Internal room state ─────────────────────────────────────────────────────

interface MatchState {
  playerIds: [string, string];
  gameMode: string;
  boardGrid: number[][];
  boardVersion: number;
  rngState: number;
  originalSeed: number;
  scores: { [playerId: string]: number };
  activePlayer: string;
  playerStates: { [playerId: string]: PlayerState };
  /** Per-player character ID (socket ID → character ID). */
  characterIds: { [playerId: string]: string };
  /** Wall-clock ms when startMatch was called. */
  startedAt: number;
  /** setInterval handle for the stamina tick. Cleared on cleanup. */
  tickInterval: ReturnType<typeof setInterval>;
  /** Extra turns remaining for the active player (from 4+ matches). */
  extraTurnsRemaining: number;
  /** Compact accepted-action log persisted to match_history on completion. */
  moveLogEntries: string[];
  /** Wall-clock ms of the previous accepted action. */
  lastLoggedActionAt: number;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function toWireStep(step: AnimatedResolveStep): ResolvedStepWire {
  return {
    matchedCells: step.matches.flatMap((m) => m.cells),
    movements: step.movements,
    newTilePositions: step.newTilePositions,
    afterGravity: step.afterGravity,
    afterRefill: step.afterRefill,
  };
}

function computePoints(steps: AnimatedResolveStep[]): number {
  let total = 0;
  for (let i = 0; i < steps.length; i++) {
    const cascadeLevel = i + 1;
    const cellCount = steps[i].matches.reduce((acc, m) => acc + m.cells.length, 0);
    total += cellCount * 10 * cascadeLevel;
  }
  return total;
}

function generatedTilesFromSteps(steps: AnimatedResolveStep[]): number[] {
  const generated: number[] = [];
  for (const step of steps) {
    for (const pos of step.newTilePositions) {
      generated.push(step.afterRefill[pos.row]![pos.col]!);
    }
  }
  return generated;
}

function flattenGrid(grid: number[][]): number[] {
  return grid.flatMap((row) => row);
}

export function boardHash(
  boardVersion: number,
  grid: number[][],
  width: number = grid[0]?.length ?? 0,
  height: number = grid.length
): string {
  const flat = flattenGrid(grid).join(",");
  return createHash("sha256")
    .update(`${boardVersion}|${width}|${height}|${flat}`)
    .digest("hex");
}

function hasLegalMove(grid: number[][]): boolean {
  const height = grid.length;
  const width = grid[0]?.length ?? 0;
  for (let r = 0; r < height; r++) {
    for (let c = 0; c < width; c++) {
      const candidates = [
        [r + 1, c],
        [r, c + 1],
      ] as const;
      for (const [r2, c2] of candidates) {
        if (r2 >= height || c2 >= width) continue;
        const board = { grid, width, height };
        const swapped = swapTiles(board, r, c, r2, c2);
        if (findMatches(swapped.grid).length > 0) return true;
      }
    }
  }
  return false;
}

function createPlayableReplacement(seed: number): { grid: number[][]; rngState: number } {
  for (let attempt = 0; attempt < 100; attempt++) {
    const nextSeed = (seed + attempt + 1) >>> 0;
    const grid = createBoard(nextSeed).grid;
    if (hasLegalMove(grid)) return { grid, rngState: nextSeed };
  }
  return { grid: createBoard((seed + 101) >>> 0).grid, rngState: (seed + 101) >>> 0 };
}

function computeOutcome(
  playerIds: [string, string],
  scores: { [pid: string]: number },
  loserId: string | null
): "P1_WIN" | "P2_WIN" | "DRAW" {
  if (loserId) {
    return loserId === playerIds[0] ? "P2_WIN" : "P1_WIN";
  }
  const s0 = scores[playerIds[0]] ?? 0;
  const s1 = scores[playerIds[1]] ?? 0;
  if (s0 > s1) return "P1_WIN";
  if (s1 > s0) return "P2_WIN";
  return "DRAW";
}

// ─── Service ─────────────────────────────────────────────────────────────────

export class MatchEngineService extends TypedEmitter<MatchEngineEvents> {
  private rooms = new Map<string, MatchState>();

  // ── Public API ─────────────────────────────────────────────────────────────

  /**
   * Initialize state for a turn_based room and emit `match_started`.
   * playerIds[0] is slot 0 (first to play), playerIds[1] is slot 1.
   */
  startMatch(
    roomId: string,
    playerIds: [string, string],
    originalSeed: number,
    gameMode: string,
    characterIds?: { [playerId: string]: string }
  ): void {
    // Idempotent: no-op if already started (prevents double-init on reconnect).
    if (this.rooms.has(roomId)) return;

    const boardGrid = createBoard(originalSeed).grid;
    const scores: { [pid: string]: number } = {
      [playerIds[0]]: 0,
      [playerIds[1]]: 0,
    };
    const selectedCharacters = characterIds ?? {
      [playerIds[0]]: DEFAULT_CHARACTER_ID,
      [playerIds[1]]: DEFAULT_CHARACTER_ID,
    };
    const playerStates: { [pid: string]: PlayerState } = {
      [playerIds[0]]: defaultPlayerState(selectedCharacters[playerIds[0]]),
      [playerIds[1]]: defaultPlayerState(selectedCharacters[playerIds[1]]),
    };
    const activePlayer = playerIds[0];

    const startedAt = Date.now();
    const tickInterval = setInterval(() => {
      this._onTick(roomId);
    }, 1000);

    const state: MatchState = {
      playerIds,
      gameMode,
      boardGrid,
      boardVersion: 1,
      rngState: originalSeed,
      originalSeed,
      scores,
      activePlayer,
      playerStates,
      characterIds: selectedCharacters,
      startedAt,
      tickInterval,
      extraTurnsRemaining: 0,
      moveLogEntries: [],
      lastLoggedActionAt: startedAt,
    };
    this.rooms.set(roomId, state);

    const snapshot = this._snapshot(state);
    this.emit("match_started", { roomId, playerIds, gameMode, snapshot });
  }

  /**
   * Remap a reconnecting player's socket id without resetting authoritative
   * board/player state.
   */
  replacePlayerId(roomId: string, oldPlayerId: string, newPlayerId: string): void {
    if (oldPlayerId === newPlayerId) return;
    const state = this.rooms.get(roomId);
    if (!state) return;

    const index = state.playerIds.indexOf(oldPlayerId);
    if (index !== -1) {
      state.playerIds[index] = newPlayerId;
    }

    if (state.activePlayer === oldPlayerId) {
      state.activePlayer = newPlayerId;
    }

    if (Object.prototype.hasOwnProperty.call(state.scores, oldPlayerId)) {
      state.scores[newPlayerId] = state.scores[oldPlayerId] ?? 0;
      delete state.scores[oldPlayerId];
    }

    if (Object.prototype.hasOwnProperty.call(state.playerStates, oldPlayerId)) {
      state.playerStates[newPlayerId] = state.playerStates[oldPlayerId]!;
      delete state.playerStates[oldPlayerId];
    }

    if (Object.prototype.hasOwnProperty.call(state.characterIds, oldPlayerId)) {
      state.characterIds[newPlayerId] = state.characterIds[oldPlayerId]!;
      delete state.characterIds[oldPlayerId];
    }
  }

  /**
   * Validate and apply a move. Emits `move_resolved` + `turn_changed` on
   * success, or `move_rejected` on any validation failure.
   */
  submitMove(
    roomId: string,
    playerId: string,
    r1: number,
    c1: number,
    r2: number,
    c2: number,
    serverReceivedAt: number = Date.now()
  ): void {
    const state = this.rooms.get(roomId);
    if (!state) return;

    // Turn-order check
    if (state.activePlayer !== playerId) {
      this.emit("move_rejected", { roomId, playerId, reason: "not_your_turn" });
      return;
    }

    // Bounds + adjacency check (reuse isValidMove by constructing a minimal move)
    const pseudoMove = { playerId, r1, c1, r2, c2, timestamp: 0 };
    if (!isValidMove(pseudoMove)) {
      const inBounds = (v: number) => Number.isInteger(v) && v >= 0 && v <= 7;
      const reason =
        !inBounds(r1) || !inBounds(c1) || !inBounds(r2) || !inBounds(c2)
          ? "out_of_bounds"
          : "non_adjacent";
      this.emit("move_rejected", { roomId, playerId, reason });
      return;
    }

    // Engine-level: must produce a match
    if (!validateProducesMatch(state.boardGrid, r1, c1, r2, c2)) {
      const current = state.playerStates[playerId];
      if (current) {
        state.playerStates[playerId] = tickStamina(current, FIZZLE_STAMINA_MS);
      }
      this.emit("swap_fizzled", {
        roomId,
        playerId,
        r1,
        c1,
        r2,
        c2,
        playerStates: this._copyPlayerStates(state),
      });
      if (current && isDead(state.playerStates[playerId]!)) {
        this.endMatchByTimeout(roomId, playerId);
      }
      return;
    }

    // Apply the move
    const boardObj = {
      grid: state.boardGrid,
      width: state.boardGrid[0]!.length,
      height: state.boardGrid.length,
    };
    const swapped = swapTiles(boardObj, r1, c1, r2, c2);
    const rng = createStatefulRng(state.rngState);
    const { grid: finalGrid, steps } = resolveBoardAnimated(swapped.grid, rng.next);

    // Advance board state
    state.boardGrid = finalGrid;
    state.boardVersion += 1;
    state.rngState = rng.state();
    const pointsEarned = computePoints(steps);
    state.scores[playerId] = (state.scores[playerId] ?? 0) + pointsEarned;
    this._appendAction(
      state,
      serverReceivedAt,
      encodeBoardMove(r1, c1, r2, c2)
    );

    // Compute extra turns from 4+ match lines
    const earned = extraTurnsFromMatches(steps.flatMap((s) => s.matches));
    state.extraTurnsRemaining = Math.max(state.extraTurnsRemaining - 1, 0) + earned;
    const turnsRemaining = () => state.extraTurnsRemaining + 1;

    // ── Apply per-step tile effects ──────────────────────────────────────────
    // For each cascade step, sample the symbols that were matched BEFORE removal.
    // The pre-step grid for step 0 is the post-swap grid; for step N it is
    // steps[N-1].afterRefill. We use these grids to read the symbol at each
    // matched cell before the engine blanked them to -1.
    const opponentId = state.playerIds.find((p) => p !== playerId) ?? playerId;
    let selfStats = state.playerStates[playerId]!;
    let oppStats = state.playerStates[opponentId]!;
    let hpKillOpponentId: string | null = null;

    // Build a list of pre-step grids indexed by cascade step.
    const preStepGrids: number[][][] = [];
    let prevGrid = swapped.grid;
    for (const step of steps) {
      preStepGrids.push(prevGrid);
      prevGrid = step.afterRefill;
    }

    // Per-step stats AFTER each cascade's effects, for the wire payload so
    // clients can animate HUD bars in lockstep with each cascade flash.
    const perStepStates: Array<Record<string, PlayerState>> = [];
    let leveledUp = false;

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!;
      const preGrid = preStepGrids[i]!;
      // Flatten all matched cells from this step with their pre-removal symbols.
      const removedCells = step.matches.flatMap((m) =>
        m.cells.map(([row, col]) => ({ row, col, symbol: preGrid[row]![col] ?? -1 }))
      );
      // Filter out any -1 symbols (shouldn't happen on a valid board).
      const validCells = removedCells.filter((c) => c.symbol >= 0);
      const counts = countTilesByType(validCells);
      const result = applyTileEffects(selfStats, oppStats, counts);
      selfStats = result.self;
      oppStats = result.opponent;
      if (result.leveledUp) leveledUp = true;

      perStepStates.push({
        [playerId]: { ...selfStats },
        [opponentId]: { ...oppStats },
      });

      if (isDead(oppStats)) {
        hpKillOpponentId = opponentId;
        break;
      }
      if (isDead(selfStats)) {
        // Self can't die from their own move in current design, but guard anyway.
        hpKillOpponentId = playerId;
        break;
      }
    }

    // Persist updated stats back into the room.
    state.playerStates[playerId] = selfStats;
    state.playerStates[opponentId] = oppStats;

    if (leveledUp) {
      this._emitLevelUp(roomId, state, playerId);
    }

    const wireSteps: ResolvedStepWire[] = steps.map((step, i) => ({
      ...toWireStep(step),
      ...(perStepStates[i] && { playerStatesAfter: perStepStates[i] }),
    }));

    // Emit move_resolved early if HP death will end the match.
    if (hpKillOpponentId !== null) {
      this.emit("move_resolved", {
        roomId,
        type: "normal_move",
        skillId: 0,
        actionInput: [c1, r1, c2, r2],
        playerId,
        nextPlayerId: state.activePlayer ?? playerId,
        turnsRemaining: turnsRemaining(),
        serverReceivedAt,
        boardVersion: state.boardVersion,
        steps: wireSteps,
        generatedTiles: generatedTilesFromSteps(steps),
        finalGrid,
        rngState: state.rngState,
        pointsEarned,
        scores: { ...state.scores },
        playerStates: this._copyPlayerStates(state),
        boardHash: boardHash(state.boardVersion, finalGrid),
      });
      this._endMatchByHp(roomId, hpKillOpponentId);
      return;
    }

    const pendingReplacement = !hasLegalMove(state.boardGrid)
      ? createPlayableReplacement(state.rngState)
      : null;

    // Switch active player only if no extra turns remaining
    if (state.extraTurnsRemaining <= 0) {
      const nextPlayer = state.playerIds.find((p) => p !== playerId) ?? playerId;
      state.activePlayer = nextPlayer;
    }

    // Emit move_resolved AFTER turn switch so nextPlayerId reflects who acts next.
    this.emit("move_resolved", {
      roomId,
      type: "normal_move",
      skillId: 0,
      actionInput: [c1, r1, c2, r2],
      playerId,
      nextPlayerId: state.activePlayer ?? playerId,
      turnsRemaining: turnsRemaining(),
      serverReceivedAt,
      boardVersion: state.boardVersion,
      steps: wireSteps,
      generatedTiles: generatedTilesFromSteps(steps),
      finalGrid,
      rngState: state.rngState,
      pointsEarned,
      scores: { ...state.scores },
      playerStates: this._copyPlayerStates(state),
      boardHash: boardHash(state.boardVersion, finalGrid),
    });

    if (pendingReplacement) {
      state.boardGrid = pendingReplacement.grid;
      state.rngState = pendingReplacement.rngState;
      state.boardVersion += 1;
      this.emit("board_replaced", {
        roomId,
        reason: "no_legal_moves",
        boardVersion: state.boardVersion,
        board: flattenGrid(state.boardGrid),
        boardGrid: state.boardGrid,
        rngState: state.rngState,
        playerStates: this._copyPlayerStates(state),
      });
    }
  }

  /**
   * Validate and resolve a skill activation. Emits `move_resolved` with
   * type "skill" on success, or `skill_rejected` on validation failure.
   */
  submitSkill(
    roomId: string,
    playerId: string,
    skillId: string,
    targetRow?: number,
    targetCol?: number
  ): void {
    const state = this.rooms.get(roomId);
    if (!state) return;

    // Turn-order check
    if (state.activePlayer !== playerId) {
      this.emit("skill_rejected", { roomId, playerId, reason: "not_your_turn" });
      return;
    }

    // Find the character + skill definition
    const characterId = state.characterIds[playerId] ?? "cat";
    let charDef;
    try {
      charDef = getCharacter(characterId);
    } catch {
      this.emit("skill_rejected", { roomId, playerId, reason: "unknown_character" });
      return;
    }
    const skill = charDef.skills.find((s) => s.id === skillId);
    if (!skill) {
      this.emit("skill_rejected", { roomId, playerId, reason: "unknown_skill" });
      return;
    }

    // Mana check
    let casterStats = state.playerStates[playerId]!;
    if (casterStats.mana < skill.manaCost) {
      this.emit("skill_rejected", { roomId, playerId, reason: "insufficient_mana" });
      return;
    }
    const initialBoardVersion = state.boardVersion;

    // Targeting validation
    if (skill.targeting.kind === "single-tile") {
      if (targetRow === undefined || targetCol === undefined) {
        this.emit("skill_rejected", { roomId, playerId, reason: "target_required" });
        return;
      }
      const h = state.boardGrid.length;
      const w = state.boardGrid[0]?.length ?? 0;
      if (targetRow < 0 || targetRow >= h || targetCol < 0 || targetCol >= w) {
        this.emit("skill_rejected", { roomId, playerId, reason: "target_out_of_bounds" });
        return;
      }
    }

    // Deduct mana
    casterStats = { ...casterStats, mana: casterStats.mana - skill.manaCost };

    const opponentId = state.playerIds.find((p) => p !== playerId) ?? playerId;
    let oppStats = state.playerStates[opponentId]!;
    let totalDamage = 0;
    const skillGeneratedTiles: number[] = [];
    let leveledUp = false;

    // Resolve effects in order
    for (const effect of skill.effects) {
      if (effect.kind === "stat-change") {
        const targetStats = effect.target === "self" ? casterStats : oppStats;
        const amount = this._resolveAmount(effect.amount, casterStats, totalDamage);
        let newStats = { ...targetStats };

        if (effect.op === "damage") {
          const before = this._statValue(newStats, effect.stat);
          newStats = {
            ...newStats,
            [effect.stat]: Math.max(0, before - amount),
          };
          if (effect.target === "opponent") {
            totalDamage += before - this._statValue(newStats, effect.stat);
          }
        } else {
          const before = this._statValue(newStats, effect.stat);
          const max = this._statMax(newStats, effect.stat);
          newStats = {
            ...newStats,
            [effect.stat]: Math.min(max, before + amount),
          };
        }

        if (effect.target === "self") {
          casterStats = newStats;
        } else {
          oppStats = newStats;
        }
      } else if (effect.kind === "activate-tiles") {
        // Activate tiles on the board (clear them, apply per-tile effects, cascade)
        const selector = effect.selector;
        let cellsToActivate: Array<{ row: number; col: number }> = [];
        if (selector.kind === "target-cell" && targetRow !== undefined && targetCol !== undefined) {
          cellsToActivate = [{ row: targetRow, col: targetCol }];
        } else if (selector.kind === "all-board") {
          cellsToActivate = this._allTilePositions(state);
        } else if (selector.kind === "area-around-target" && targetRow !== undefined && targetCol !== undefined) {
          const r = selector.radius;
          for (let dr = -r; dr <= r; dr++) {
            for (let dc = -r; dc <= r; dc++) {
              const rr = targetRow + dr;
              const cc = targetCol + dc;
              if (rr >= 0 && rr < state.boardGrid.length && cc >= 0 && cc < (state.boardGrid[0]?.length ?? 0)) {
                cellsToActivate.push({ row: rr, col: cc });
              }
            }
          }
        }
        const activationResult = this._activateTiles(
          state,
          playerId,
          opponentId,
          casterStats,
          oppStats,
          cellsToActivate
        );
        casterStats = activationResult.casterStats;
        oppStats = activationResult.oppStats;
        skillGeneratedTiles.push(...activationResult.generatedTiles);
        if (activationResult.leveledUp) leveledUp = true;
      }
    }

    // Persist stats
    state.playerStates[playerId] = casterStats;
    state.playerStates[opponentId] = oppStats;

    if (leveledUp) {
      this._emitLevelUp(roomId, state, playerId);
    }

    // Switch turn if skill consumes the turn
    if (skill.consumesTurn) {
      const nextPlayer = state.playerIds.find((p) => p !== playerId) ?? playerId;
      state.activePlayer = nextPlayer;
      state.extraTurnsRemaining = 0;
    }

    const serverReceivedAt = Date.now();
    this._appendAction(
      state,
      serverReceivedAt,
      encodeSkillAction(skillId, targetRow, targetCol)
    );

    const boardChanged = state.boardVersion !== initialBoardVersion;
    this.emit("move_resolved", {
      roomId,
      type: "skill",
      skillId,
      actionInput:
        targetRow !== undefined && targetCol !== undefined ? [targetCol, targetRow] : [],
      playerId,
      nextPlayerId: state.activePlayer ?? playerId,
      turnsRemaining: state.extraTurnsRemaining + 1,
      serverReceivedAt,
      boardVersion: state.boardVersion,
      generatedTiles: boardChanged ? skillGeneratedTiles : [],
      finalGrid: state.boardGrid,
      rngState: state.rngState,
      boardHash: boardHash(state.boardVersion, state.boardGrid),
      playerStates: this._copyPlayerStates(state),
    });

    // HP death check
    if (isDead(oppStats)) {
      this._endMatchByHp(roomId, opponentId);
      return;
    }
    if (isDead(casterStats)) {
      this._endMatchByHp(roomId, playerId);
      return;
    }
  }

  private _resolveAmount(
    amountExpr: { kind: string; [k: string]: unknown },
    casterStats: PlayerState,
    damageDealtSoFar: number
  ): number {
    switch (amountExpr.kind) {
      case "flat":
        return (amountExpr as { kind: "flat"; value: number }).value;
      case "atk-multiplier": {
        const factor = (amountExpr as { kind: "atk-multiplier"; factor: number }).factor;
        const levelScaling = 1 + 0.1 * Math.max(casterStats.lv - 1, 0);
        return Math.round(factor * casterStats.atk * levelScaling);
      }
      case "fraction-of-damage-dealt": {
        const fraction = (amountExpr as { kind: "fraction-of-damage-dealt"; fraction: number }).fraction;
        return Math.round(damageDealtSoFar * fraction);
      }
      default:
        return 0;
    }
  }

  private _statValue(stats: PlayerState, stat: "health" | "mana" | "stamina"): number {
    return stats[stat];
  }

  private _statMax(stats: PlayerState, stat: "health" | "mana" | "stamina"): number {
    switch (stat) {
      case "health":
        return stats.maxHealth;
      case "mana":
        return stats.maxMana;
      case "stamina":
        return stats.maxStamina;
    }
  }

  private _allTilePositions(state: MatchState): Array<{ row: number; col: number }> {
    const positions: Array<{ row: number; col: number }> = [];
    for (let r = 0; r < state.boardGrid.length; r++) {
      for (let c = 0; c < (state.boardGrid[0]?.length ?? 0); c++) {
        positions.push({ row: r, col: c });
      }
    }
    return positions;
  }

  /**
   * Activate specific tiles on the board: clear them, apply per-tile effects,
   * then apply gravity + refill + cascade. Mutates state.boardGrid in place.
   */
  private _activateTiles(
    state: MatchState,
    playerId: string,
    opponentId: string,
    casterStats: PlayerState,
    oppStats: PlayerState,
    cells: Array<{ row: number; col: number }>
  ): {
    casterStats: PlayerState;
    oppStats: PlayerState;
    generatedTiles: number[];
    leveledUp: boolean;
  } {
    if (cells.length === 0) {
      return { casterStats, oppStats, generatedTiles: [], leveledUp: false };
    }

    // Count tile types from activated cells for per-tile effects
    const activatedSymbols: Array<{ row: number; col: number; symbol: number }> = [];
    for (const cell of cells) {
      const symbol = state.boardGrid[cell.row]?.[cell.col] ?? -1;
      if (symbol >= 0) {
        activatedSymbols.push({ ...cell, symbol });
        state.boardGrid[cell.row]![cell.col] = -1; // clear
      }
    }

    // Apply per-tile effects (heal, mana, exp, food) from activated tiles
    const counts = countTilesByType(activatedSymbols);
    const tileResult = applyTileEffects(casterStats, oppStats, counts);
    casterStats = tileResult.self;
    oppStats = tileResult.opponent;
    let leveledUp = tileResult.leveledUp;

    if (activatedSymbols.length === 0) {
      return { casterStats, oppStats, generatedTiles: [], leveledUp };
    }

    // After clearing, apply gravity + refill, then run cascade.
    // resolveBoardAnimated starts by finding matches — if we just cleared
    // tiles there may be no matches yet. So we first apply gravity + refill
    // to get a playable board, then run the cascade loop on it.
    const rng = createStatefulRng(state.rngState);

    // Apply gravity: tiles fall into cleared positions
    const height = state.boardGrid.length;
    const width = state.boardGrid[0]?.length ?? 0;
    for (let c = 0; c < width; c++) {
      const colTiles: number[] = [];
      for (let r = 0; r < height; r++) {
        const t = state.boardGrid[r]![c]!;
        if (t >= 0) colTiles.push(t);
      }
      // Fill from bottom
      for (let r = height - 1; r >= 0; r--) {
        const idx = colTiles.length - (height - r);
        state.boardGrid[r]![c] = idx >= 0 ? colTiles[idx]! : -1;
      }
    }

    // Refill empty cells with new tiles
    const generatedTiles: number[] = [];
    for (let c = 0; c < width; c++) {
      for (let r = height - 1; r >= 0; r--) {
        if (state.boardGrid[r]![c] === -1) {
          const tile = Math.floor(rng.next() * NUM_SYMBOLS);
          state.boardGrid[r]![c] = tile;
          generatedTiles.push(tile);
        }
      }
    }

    // Now run the cascade loop (find matches → remove → gravity → refill → repeat)
    const { grid: finalGrid, steps } = resolveBoardAnimated(state.boardGrid, rng.next);
    generatedTiles.push(...generatedTilesFromSteps(steps));
    state.boardGrid = finalGrid;
    state.boardVersion += 1;
    state.rngState = rng.state();

    // Apply per-step tile effects from cascade matches
    for (const step of steps) {
      const removedCells = step.matches.flatMap((m) =>
        m.cells.map(([row, col]) => ({
          row,
          col,
          symbol: step.afterGravity[row]?.[col] ?? -1,
        }))
      );
      const validCells = removedCells.filter((c) => c.symbol >= 0);
      if (validCells.length > 0) {
        const cascadeCounts = countTilesByType(validCells);
        const cascadeResult = applyTileEffects(casterStats, oppStats, cascadeCounts);
        casterStats = cascadeResult.self;
        oppStats = cascadeResult.opponent;
        if (cascadeResult.leveledUp) leveledUp = true;
      }
    }

    return { casterStats, oppStats, generatedTiles, leveledUp };
  }

  /**
   * Forfeit — the named player loses. Emits `match_ended` and clears state.
   */
  forfeit(roomId: string, playerId: string): void {
    const state = this.rooms.get(roomId);
    if (!state) return;

    const now = Date.now();
    this._appendAction(state, now, FORFEIT_LOG_TOKEN);
    const durationMs = now - state.startedAt;
    const outcome = computeOutcome(state.playerIds, state.scores, playerId);

    this.emit("match_ended", {
      roomId,
      loserId: playerId,
      loserReason: "time",
      outcome,
      scores: { ...state.scores },
      durationMs,
      playerStates: this._copyPlayerStates(state),
      moveLog: this._moveLog(state),
      originalSeed: state.originalSeed,
    });

    this._clearTick(state);
    this.rooms.delete(roomId);
  }

  /**
   * Exposed for testing and future GM use: forcibly end a match because a
   * player's HP hit zero. Emits `match_ended` with `loserReason: "hp"`.
   * No-op if the room doesn't exist or is already ended.
   */
  endMatchByHpDeath(roomId: string, loserId: string): void {
    this._endMatchByHp(roomId, loserId);
  }

  /**
   * Return the current snapshot for rejoin.
   * Returns null if the room is not managed by this service.
   */
  getSnapshot(roomId: string): MatchSnapshot | null {
    const state = this.rooms.get(roomId);
    if (!state) return null;
    return this._snapshot(state);
  }

  /**
   * Called when the active player's stamina hits zero.
   * Emits `match_ended` and clears state.
   */
  endMatchByTimeout(roomId: string, loserId: string): void {
    const state = this.rooms.get(roomId);
    if (!state) return;

    const durationMs = Date.now() - state.startedAt;
    const outcome = computeOutcome(state.playerIds, state.scores, loserId);

    this.emit("match_ended", {
      roomId,
      loserId,
      loserReason: "time",
      outcome,
      scores: { ...state.scores },
      durationMs,
      playerStates: this._copyPlayerStates(state),
      moveLog: this._moveLog(state),
      originalSeed: state.originalSeed,
    });

    this._clearTick(state);
    this.rooms.delete(roomId);
  }

  /**
   * Remove in-memory state for a room (called after all side-effects are
   * done). Idempotent.
   */
  cleanup(roomId: string): void {
    const state = this.rooms.get(roomId);
    if (state) {
      this._clearTick(state);
      this.rooms.delete(roomId);
    }
  }

  /**
   * Returns true if this service currently manages the given room.
   * Used by SocketBridge to route move/forfeit events.
   */
  hasRoom(roomId: string): boolean {
    return this.rooms.has(roomId);
  }

  // ── HP-death end ───────────────────────────────────────────────────────────

  private _endMatchByHp(roomId: string, loserId: string): void {
    const state = this.rooms.get(roomId);
    if (!state) return;

    const durationMs = Date.now() - state.startedAt;
    const outcome = computeOutcome(state.playerIds, state.scores, loserId);

    this.emit("match_ended", {
      roomId,
      loserId,
      loserReason: "hp",
      outcome,
      scores: { ...state.scores },
      durationMs,
      playerStates: this._copyPlayerStates(state),
      moveLog: this._moveLog(state),
      originalSeed: state.originalSeed,
    });

    this._clearTick(state);
    this.rooms.delete(roomId);
  }

  // ── Tick ───────────────────────────────────────────────────────────────────

  private _onTick(roomId: string): void {
    const state = this.rooms.get(roomId);
    if (!state) return;

    const activeState = state.playerStates[state.activePlayer];
    if (!activeState) return;

    // Pure update — tickStamina returns a new object; reassign into the map.
    const updated = tickStamina(activeState, 1000);
    state.playerStates[state.activePlayer] = updated;

    if (updated.stamina <= 0) {
      const loserId = state.activePlayer;
      this.endMatchByTimeout(roomId, loserId);
    }
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  private _snapshot(state: MatchState): MatchSnapshot {
    return {
      boardGrid: state.boardGrid,
      boardVersion: state.boardVersion,
      rngState: state.rngState,
      originalSeed: state.originalSeed,
      scores: { ...state.scores },
      activePlayer: state.activePlayer,
      playerStates: this._copyPlayerStates(state),
      characterIds: { ...state.characterIds },
      extraTurnsRemaining: state.extraTurnsRemaining,
    };
  }

  private _copyPlayerStates(state: MatchState): { [pid: string]: PlayerState } {
    const copy: { [pid: string]: PlayerState } = {};
    for (const [pid, ps] of Object.entries(state.playerStates)) {
      copy[pid] = { ...ps };
    }
    return copy;
  }

  private _emitLevelUp(
    roomId: string,
    state: MatchState,
    playerId: string
  ): void {
    const playerState = state.playerStates[playerId];
    if (!playerState) return;
    this.emit("level_up", {
      roomId,
      playerId,
      newLevel: playerState.lv,
      playerStates: this._copyPlayerStates(state),
    });
  }

  private _appendAction(state: MatchState, now: number, action: string): void {
    state.lastLoggedActionAt = appendTimedAction(
      state.moveLogEntries,
      state.lastLoggedActionAt,
      now,
      action
    );
  }

  private _moveLog(state: MatchState): string {
    return state.moveLogEntries.join(",");
  }

  private _clearTick(state: MatchState): void {
    clearInterval(state.tickInterval);
  }
}
