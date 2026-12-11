import type { FunctionDeps } from "../functions";
import { expireAllDueViews } from "../modules/access/view-end";
import type { CronName } from "./schedule";

/** What a scheduled run gets: the database and configuration, and a signal that fires when the worker stops. */
export type JobCtx = FunctionDeps & { signal: AbortSignal };
export type JobHandler = (ctx: JobCtx) => Promise<unknown>;

/** Each module registers its cron's handler here when it ports it; schedule.ts names the owner of each. */
export const cronHandlers: Partial<Record<CronName, JobHandler>> = {
  "viewAs.expireDue": expireAllDueViews,
};

/** The crons in `list` without a handler, which the gate (`bun tools/crons.ts check`) refuses. */
export function missingHandlers<Spec extends { name: CronName }>(list: readonly Spec[], handlers = cronHandlers) {
  return list.filter((spec) => !handlers[spec.name]);
}
