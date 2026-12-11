import { type FunctionDeps, runMutation } from "../functions";
import { expireAllDueViews } from "../modules/access/view-end";
import { rebuild as rebuildMemberCounts } from "../modules/members/counts";
import type { JobName } from "./queues";
import type { CronName } from "./schedule";

/**
 * What a job gets: the database, configuration and job queue (to send a continuation), a signal that fires when the
 * worker stops, and the data it was sent with (`{}` from a schedule).
 */
export type JobCtx = FunctionDeps & { signal: AbortSignal };
export type JobHandler = (ctx: JobCtx, data: Record<string, unknown>) => Promise<unknown>;

/** Each module registers its crons' and jobs' handlers here when it ports them; schedule.ts names each cron's owner. */
export const jobHandlers: Partial<Record<JobName, JobHandler>> = {
  "viewAs.expireDue": expireAllDueViews,
  "memberCounts.rebuild": (ctx) => runMutation(ctx, null, rebuildMemberCounts, {}),
};

/** The crons in `list` without a handler, which the gate (`bun tools/crons.ts check`) refuses. */
export function missingHandlers<Spec extends { name: CronName }>(list: readonly Spec[], handlers = jobHandlers) {
  return list.filter((spec) => !handlers[spec.name]);
}
