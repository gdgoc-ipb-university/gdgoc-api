import { and, count, eq, gt } from "drizzle-orm";
import { RANK_CAP } from "../../../packages/shared/src/lib/bogor-run/leaderboard";
import type { Tx } from "../../db/client";
import { gameBests, gameStats } from "../../db/schema/bogor-run";
import { unique } from "../../db/unique";

export async function bestOf(db: Tx, ownerId: string, key: string) {
  return unique(await db.select().from(gameBests).where(and(eq(gameBests.ownerId, ownerId), eq(gameBests.period, key))).limit(2), "best per player and period");
}

export async function statsOf(db: Tx, key: string) {
  return unique(await db.select().from(gameStats).where(eq(gameStats.period, key)).limit(2), "stats for period");
}

/** Ties share a rank. Stop counting as soon as the UI would show "1000+". */
export async function rankOf(db: Tx, key: string, score: number) {
  const higher = db.select({ id: gameBests.id }).from(gameBests)
    .where(and(eq(gameBests.period, key), eq(gameBests.hidden, false), gt(gameBests.score, score)))
    .limit(RANK_CAP).as("higher");
  const [{ above }] = await db.select({ above: count() }).from(higher);
  return above < RANK_CAP ? above + 1 : null;
}
