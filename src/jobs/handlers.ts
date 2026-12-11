import { type FunctionDeps, runMutation } from "../functions";
import { expireAllDueViews } from "../modules/access/view-end";
import { daily, embedMissing } from "../modules/gogo/memory";
import { purge } from "../modules/gogo/purge";
import { rebuild as rebuildMemberCounts } from "../modules/members/counts";
import { purgePhotos } from "../modules/members/photos";
import type { JobName } from "./queues";

/**
 * What a job gets: the database, configuration and job queue (to send a continuation), a signal that fires when the
 * worker stops, and the data it was sent with (`{}` from a schedule).
 */
export type JobCtx = FunctionDeps & { signal: AbortSignal };
export type JobHandler = (ctx: JobCtx, data: Record<string, unknown>) => Promise<unknown>;

/** Each module registers its crons' and jobs' handlers here when it ports them; schedule.ts names each cron's owner. */
export const jobHandlers: Partial<Record<JobName, JobHandler>> = {
  "gogo.purge": (ctx) => runMutation(ctx, null, purge, {}),
  "gogoMemory.daily": (ctx) => daily(ctx),
  "gogoMemory.embedMissing": embedMissing,
  "viewAs.expireDue": expireAllDueViews,
  "memberCounts.rebuild": (ctx) => runMutation(ctx, null, rebuildMemberCounts, {}),
  "photos.purge": purgePhotos,
};

/** The crons or one-off jobs in `list` without a handler, which the gate (`bun tools/crons.ts check`) refuses. */
export function missingHandlers<Spec extends { name: JobName }>(list: readonly Spec[], handlers = jobHandlers) {
  return list.filter((spec) => !handlers[spec.name]);
}
