// Every scheduled run, in UTC: gdgoc-web convex/crons.ts at the same times, plus the view-as expiry (#6). The worker
// schedules a row once its handler is registered in handlers.ts; `bun tools/crons.ts check` fails while a row has none.

export type CronSpec = {
  /** The pg-boss queue name: the Convex function the cron ran. */
  name: string;
  /** Minute, hour, day of month, month, day of week, in UTC. */
  cron: string;
  what: string;
  /** The issue that ports its handler. */
  owner: string;
  /** Further tries after a failure, with backoff; the incident channel hears of the last one. */
  retryLimit: number;
  /**
   * After the worker was down at its time: `once` runs it at the next pass, `skip` waits for the next time. Pausing is
   * not missing: a paused run happens and does nothing.
   */
  missed: "once" | "skip";
};

export const crons = [
  { name: "leagueUploads.reconcile", cron: "* * * * *", what: "recover missed Tech League file checks and report overdue verification", owner: "#173", retryLimit: 0, missed: "skip" },
  { name: "assignments.cleanupUploads", cron: "17 * * * *", what: "remove unclaimed assignment uploads and profile photos", owner: "#9", retryLimit: 2, missed: "skip" },
  { name: "flags.rebuildBoard", cron: "0 20 * * *", what: "rebuild the Challenge board (03:00 WIB)", owner: "#9", retryLimit: 3, missed: "once" },
  { name: "bogorRun.pruneRuns", cron: "41 20 * * *", what: "remove Bogor Run run records after 30 days", owner: "#15", retryLimit: 3, missed: "once" },
  { name: "gogo.purge", cron: "53 20 * * *", what: "purge Gogo tombstones after 30 days and audit rows after a year", owner: "#14", retryLimit: 3, missed: "once" },
  { name: "gogoMemory.daily", cron: "1 21 * * *", what: "embed Gogo facts still without a vector, and drop stray vectors", owner: "#14", retryLimit: 3, missed: "once" },
  { name: "discordRoles.reconcile", cron: "7 21 * * *", what: "sync every linked member's Discord roles", owner: "#13", retryLimit: 3, missed: "once" },
  { name: "memberCounts.rebuild", cron: "13 21 * * *", what: "recount the staff overview's member counts", owner: "#7", retryLimit: 3, missed: "once" },
  { name: "ngonlenin.poll", cron: "* * * * *", what: "read pending Tech League payments at Ngonlenin", owner: "#11", retryLimit: 0, missed: "skip" },
  { name: "viewAs.expireDue", cron: "* * * * *", what: "end the view-as sessions past their time, with a log line", owner: "#6", retryLimit: 0, missed: "skip" },
] as const satisfies readonly CronSpec[];

export type CronName = (typeof crons)[number]["name"];
