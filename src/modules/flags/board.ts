import { flagBoardState } from "../../db/schema/programs";
import type { MutationCtx } from "../../functions";

/** How long after a change the stored Challenge board is rebuilt; changes in between share that one rebuild (#624). */
export const BOARD_REFRESH_MS = 10_000;
/** A rebuild asked for longer ago than this without running is treated as lost, and the next request schedules another. */
export const BOARD_STALE_REQUEST_MS = 5 * 60_000;

/**
 * Asks for a rebuild of the stored board BOARD_REFRESH_MS from now, unless one is already waiting: a burst of changes costs
 * one rebuild, a run of the `flags.rebuildBoard` cron's queue, which clears `pendingAt`. From convex/flags.ts; the board
 * and its rebuild come with #9.
 */
export async function requestBoardRebuild({ db, scheduler }: MutationCtx) {
  const now = Date.now();
  const [state] = await db.select().from(flagBoardState).limit(1);
  if (state?.pendingAt != null && now - state.pendingAt < BOARD_STALE_REQUEST_MS) return;
  if (state) await db.update(flagBoardState).set({ pendingAt: now });
  else await db.insert(flagBoardState).values({ pendingAt: now });
  await scheduler.runAfter(BOARD_REFRESH_MS, "flags.rebuildBoard");
}
