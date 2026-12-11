import type { CronName } from "./schedule";

// One-off jobs, which a mutation sends with `ctx.scheduler` as Convex's `ctx.scheduler.runAfter` did. A module adds its
// row here, and its handler in handlers.ts, in the PR that ports the job. Crons are queues too: a cron's handler can
// send its own continuation (a next page) to its cron's queue.

export type JobSpec = {
  name: string;
  /** What it does, for the gate and `bun tools/crons.ts status`. */
  what: string;
  /** The issue that ports its handler. */
  owner: string;
  /** Further tries after a failure, with backoff. */
  retryLimit: number;
};

export const jobs = [
  // Sent when a change gives a member other Discord roles (finishing onboarding, #7), in place of Convex's
  // `syncRolesOf`: the handler runs `requestRoleSync` for the member's link, if any. Waits in its queue until #13.
  { name: "discordRoles.syncOwner", what: "request a Discord role sync for one member", owner: "#13", retryLimit: 3 },
  // Deletes from R2 the photos a newer upload replaced, refused uploads and removed photos (#7).
  { name: "photos.purge", what: "delete replaced, refused and removed profile photos from R2", owner: "#7", retryLimit: 5 },
] as const satisfies readonly JobSpec[];

/** Every queue a mutation may send to. */
export type JobName = CronName | (typeof jobs)[number]["name"];
