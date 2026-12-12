import { inArray, lt } from "drizzle-orm";
import { t } from "elysia";
import { gameRuns } from "../../db/schema/bogor-run";
import { mutation, runMutation } from "../../functions";
import type { JobCtx } from "../../jobs/handlers";

// A token expires after at most 13 hours. Dropping these nonces cannot reopen a run.
export const RUN_RETENTION = 30 * 86_400_000;
const batchSize = 1000;

export const pruneRuns = mutation({
  internal: true,
  args: t.Object({}),
  handler: async ({ db }) => {
    const old = db.select({ id: gameRuns.id }).from(gameRuns).where(lt(gameRuns.submittedAt, Date.now() - RUN_RETENTION))
      .orderBy(gameRuns.submittedAt, gameRuns.creationTime, gameRuns.id).limit(batchSize);
    return (await db.delete(gameRuns).where(inArray(gameRuns.id, old)).returning({ id: gameRuns.id })).length;
  },
});

export async function pruneAllRuns(ctx: JobCtx) {
  let total = 0;
  while (!ctx.signal.aborted) {
    const removed = await runMutation(ctx, null, pruneRuns, {});
    total += removed;
    if (removed < batchSize) break;
  }
  return total;
}
