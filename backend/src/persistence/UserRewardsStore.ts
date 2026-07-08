/**
 * UserRewardsStore — out-of-game reward ledger and soft-currency wallet.
 *
 * Rewards are idempotent by caller-provided key. Match completion uses a
 * match/user key so reconnects, duplicate socket events, or retry paths cannot
 * double-award XP or coins.
 */

import type { Pool, QueryResult, QueryResultRow } from "pg";
import {
  deriveProgressView,
  type UserProgressStore,
  type UserProgressView,
} from "./UserProgressStore";

export interface UserState extends UserProgressView {
  coins: number;
}

export interface UserRewardInput {
  userId: string;
  idempotencyKey: string;
  source: string;
  xpDelta: number;
  coinsDelta: number;
}

export interface UserRewardResult extends UserState {
  xpDelta: number;
  coinsDelta: number;
  duplicate: boolean;
}

export interface UserRewardsStore {
  getUserState(userId: string): Promise<UserState>;
  awardReward(input: UserRewardInput): Promise<UserRewardResult>;
}

interface Queryable {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<T>>;
}

export class PgUserRewardsStore implements UserRewardsStore {
  constructor(private readonly pool: Pool) {}

  async getUserState(userId: string): Promise<UserState> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await this._ensureRows(client, userId);
      const state = await this._readUserState(client, userId);
      await client.query("COMMIT");
      return state;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async awardReward(input: UserRewardInput): Promise<UserRewardResult> {
    const xpDelta = Math.max(0, Math.floor(input.xpDelta));
    const coinsDelta = Math.max(0, Math.floor(input.coinsDelta));
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await this._ensureRows(client, input.userId);

      const inserted = await client.query<{ idempotency_key: string }>(
        `INSERT INTO user_reward_ledger
             (user_id, idempotency_key, source, xp_delta, coins_delta)
             VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (idempotency_key) DO NOTHING
          RETURNING idempotency_key`,
        [input.userId, input.idempotencyKey, input.source, xpDelta, coinsDelta]
      );
      const duplicate = inserted.rows.length === 0;

      if (!duplicate) {
        await client.query(
          `UPDATE user_progress
              SET xp = xp + $2,
                  updated_at = now()
            WHERE user_id = $1`,
          [input.userId, xpDelta]
        );
        await client.query(
          `UPDATE user_wallet
              SET coins = coins + $2,
                  updated_at = now()
            WHERE user_id = $1`,
          [input.userId, coinsDelta]
        );
      }

      const state = await this._readUserState(client, input.userId);
      await client.query("COMMIT");
      return {
        ...state,
        xpDelta: duplicate ? 0 : xpDelta,
        coinsDelta: duplicate ? 0 : coinsDelta,
        duplicate,
      };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  private async _ensureRows(
    client: Queryable,
    userId: string
  ): Promise<void> {
    await client.query(
      `INSERT INTO user_progress (user_id, xp, updated_at)
            VALUES ($1, 0, now())
       ON CONFLICT (user_id) DO NOTHING`,
      [userId]
    );
    await client.query(
      `INSERT INTO user_wallet (user_id, coins, updated_at)
            VALUES ($1, 0, now())
       ON CONFLICT (user_id) DO NOTHING`,
      [userId]
    );
  }

  private async _readUserState(
    client: Queryable,
    userId: string
  ): Promise<UserState> {
    const res = await client.query<{
      xp: number;
      default_character_id: string;
      coins: number;
    }>(
      `SELECT p.xp, p.default_character_id, w.coins
         FROM user_progress p
         JOIN user_wallet w ON w.user_id = p.user_id
        WHERE p.user_id = $1`,
      [userId]
    );
    const row = res.rows[0];
    return {
      ...deriveProgressView({
        xp: row?.xp ?? 0,
        defaultCharacterId: row?.default_character_id ?? "cat",
      }),
      coins: row?.coins ?? 0,
    };
  }
}

export class InMemoryUserRewardsStore implements UserRewardsStore {
  private readonly coins = new Map<string, number>();
  private readonly ledger = new Set<string>();

  constructor(private readonly progressStore: UserProgressStore) {}

  async getUserState(userId: string): Promise<UserState> {
    const progress =
      (await this.progressStore.get(userId)) ??
      (await this.progressStore.addXp(userId, 0));
    return {
      ...deriveProgressView(progress),
      coins: this.coins.get(userId) ?? 0,
    };
  }

  async awardReward(input: UserRewardInput): Promise<UserRewardResult> {
    const xpDelta = Math.max(0, Math.floor(input.xpDelta));
    const coinsDelta = Math.max(0, Math.floor(input.coinsDelta));
    if (this.ledger.has(input.idempotencyKey)) {
      return {
        ...(await this.getUserState(input.userId)),
        xpDelta: 0,
        coinsDelta: 0,
        duplicate: true,
      };
    }

    this.ledger.add(input.idempotencyKey);
    await this.progressStore.addXp(input.userId, xpDelta);
    this.coins.set(input.userId, (this.coins.get(input.userId) ?? 0) + coinsDelta);
    return {
      ...(await this.getUserState(input.userId)),
      xpDelta,
      coinsDelta,
      duplicate: false,
    };
  }
}
