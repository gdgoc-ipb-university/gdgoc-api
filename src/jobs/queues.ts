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
  { name: "leagueUploads.verify", what: "verify a private snapshot of a Tech League work", owner: "#173", retryLimit: 3 },
  { name: "leagueSubmissions.finish", what: "resolve a hand-in whose checks have settled", owner: "#173", retryLimit: 3 },
  { name: "gogoMemory.embedMissing", what: "embed new or edited Gogo facts", owner: "#14", retryLimit: 3 },
  { name: "leaguePayments.create", what: "create one claimed payment at Ngonlenin", owner: "#11", retryLimit: 0 },
  { name: "discord.join", what: "join a linked Discord account to the server", owner: "#13", retryLimit: 3 },
  { name: "discordRoles.sync", what: "update managed Discord roles for one link", owner: "#13", retryLimit: 3 },
  // Sent when a change gives a member other Discord roles (finishing onboarding, #7; solving the Discord flag task,
  // gdgoc-web#967), in place of Convex's
  // `syncRolesOf`: the handler runs `requestRoleSync` for the member's link, if any.
  { name: "discordRoles.syncOwner", what: "request a Discord role sync for one member", owner: "#13", retryLimit: 3 },
  // Deletes from R2 the photos a newer upload replaced, refused uploads and removed photos (#7).
  { name: "photos.purge", what: "delete replaced, refused and removed profile photos from R2", owner: "#7", retryLimit: 5 },
  // Sent when a Discord link goes (account deletion, #8; unlinking, #13), in place of Convex's
  // `scheduleRoleRemoval` job: `{ removalId, requestedAt, attempt }` of a discordRoleRemovals row.
  { name: "discordRoles.removeRoles", what: "take the site's Discord roles off an unlinked account", owner: "#13", retryLimit: 3 },
  // `{ keys }`: registration documents whose rows went with a member leaving their team (account deletion, #8). Waits until #12.
  { name: "leagueDocuments.purge", what: "delete removed Tech League registration documents from R2", owner: "#12", retryLimit: 5 },
  // `{ keys }`: a deleted account's attached and pending submission files (#8), which Convex deleted in the mutation. Waits until #9.
  { name: "assignments.purgeFiles", what: "delete a deleted account's submission files from storage", owner: "#9", retryLimit: 5 },
] as const satisfies readonly JobSpec[];

/** Every queue a mutation may send to. */
export type JobName = CronName | (typeof jobs)[number]["name"];
