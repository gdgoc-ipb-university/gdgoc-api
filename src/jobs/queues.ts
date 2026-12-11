import type { CronName } from "./schedule";

// One-off jobs, which a mutation sends with `ctx.scheduler` as Convex's `ctx.scheduler.runAfter` did. A module adds its
// row here, and its handler in handlers.ts, in the PR that ports the job. Crons are queues too: a cron's handler can
// send its own continuation (a next page) to its cron's queue.

export type JobSpec = {
  name: string;
  /** The issue that ports it. */
  owner: string;
  /** Further tries after a failure, with backoff. Convex retried none: its handlers rescheduled themselves. */
  retryLimit: number;
};

export const jobs = [] as const satisfies readonly JobSpec[];

/** Every queue a mutation may send to. */
export type JobName = CronName | (typeof jobs)[number]["name"];
