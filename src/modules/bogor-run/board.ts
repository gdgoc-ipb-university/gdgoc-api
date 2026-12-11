import { and, eq, ne } from "drizzle-orm";
import type { Tx } from "../../db/client";
import { gameBests, gamePlayers } from "../../db/schema/bogor-run";

/**
 * Re-derives whether a player's bests are hidden: by staff (gamePlayers.hiddenAt) or because the account is deactivated.
 * dashboard.setActive calls this, so deactivation hides a player and reactivation restores them unless staff hid them too.
 * From convex/bogorRun.ts; the rest of the module comes with #15.
 */
export async function syncBoardVisibility(db: Tx, ownerId: string, inactive: boolean) {
  const [player] = await db.select({ hiddenAt: gamePlayers.hiddenAt }).from(gamePlayers).where(eq(gamePlayers.ownerId, ownerId));
  const hidden = inactive || Boolean(player?.hiddenAt);
  await db.update(gameBests).set({ hidden }).where(and(eq(gameBests.ownerId, ownerId), ne(gameBests.hidden, hidden)));
}
