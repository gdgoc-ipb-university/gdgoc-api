import { and, eq, ne } from "drizzle-orm";
import type { Tx } from "../../db/client";
import { gameBests, gamePlayers } from "../../db/schema/bogor-run";
import { notifyBoard } from "./notice";

/**
 * Re-derives whether a player's bests are hidden: by staff (gamePlayers.hiddenAt) or because the account is deactivated.
 * dashboard.setActive calls this, so deactivation hides a player and reactivation restores them unless staff hid them too.
 */
export async function syncBoardVisibility(db: Tx, ownerId: string, inactive: boolean) {
  const [player] = await db.select({ hiddenAt: gamePlayers.hiddenAt }).from(gamePlayers).where(eq(gamePlayers.ownerId, ownerId));
  const hidden = inactive || Boolean(player?.hiddenAt);
  const changed = await db.update(gameBests).set({ hidden }).where(and(eq(gameBests.ownerId, ownerId), ne(gameBests.hidden, hidden)))
    .returning({ id: gameBests.id });
  // Staff see inactivity and moderation details even if the player stays hidden for another reason.
  if (changed.length || player) await notifyBoard(db);
}
