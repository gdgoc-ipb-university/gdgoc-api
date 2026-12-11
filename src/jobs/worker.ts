import type { SQL } from "bun";
import { fromBunSql, PgBoss } from "pg-boss";
import type { FunctionDeps } from "../functions";
import type { JobAlert } from "./alerts";
import { cronHandlers, type JobHandler } from "./handlers";
import { type CronName, crons as cronTable, type CronSpec } from "./schedule";
import { cronsPaused } from "./switch";

/** pg-boss's tables live apart from the app's, in a schema of their own that it creates and migrates. */
export const QUEUE_SCHEMA = "pgboss";

/** pg-boss on Bun's own driver. The caller keeps the client and closes it after `stop()`. */
export const createBoss = (client: SQL) => new PgBoss({ db: fromBunSql(client), schema: QUEUE_SCHEMA });

/** How a run ended, for the log and for tests to wait on. */
export type RunEvent = { name: string; outcome: "done" | "skipped" | "failed" };

type WorkerOptions = {
  deps: FunctionDeps;
  alert: JobAlert;
  crons?: readonly (CronSpec & { name: CronName })[];
  handlers?: Partial<Record<CronName, JobHandler>>;
  onRun?: (event: RunEvent) => void;
  pollingIntervalSeconds?: number;
  /** The first retry's delay; later ones back off from it. Tests pass 0. */
  retryDelaySeconds?: number;
};

/**
 * One scheduled run. A run the schedule sent does nothing while crons are paused, so the switch needs no restart; a run
 * sent by hand (`manual`) always goes. The last failed try posts an alert before pg-boss marks the job failed.
 */
export async function runCron(
  { deps, alert, onRun }: Pick<WorkerOptions, "deps" | "alert" | "onRun">, name: CronName, handler: JobHandler,
  job: { data: { trigger?: string } | null; retryCount: number; retryLimit: number; signal: AbortSignal },
) {
  if (job.data?.trigger !== "manual" && await cronsPaused(deps.db)) {
    console.log(`Cron ${name} skipped: crons are paused`);
    onRun?.({ name, outcome: "skipped" });
    return;
  }
  try {
    await handler({ ...deps, signal: job.signal });
    onRun?.({ name, outcome: "done" });
  } catch (error) {
    if (job.retryCount >= job.retryLimit) await alert(name, error, job.retryCount + 1);
    onRun?.({ name, outcome: "failed" });
    throw error;
  }
}

/**
 * Creates a queue per cron, schedules the ones with a handler, unschedules any other schedule, and works them one at a
 * time per queue. Returns the crons left out for want of a handler.
 */
export async function startWorker(boss: PgBoss, options: WorkerOptions) {
  const { crons = cronTable, handlers = cronHandlers, pollingIntervalSeconds, retryDelaySeconds = 30 } = options;
  const ready = crons.filter((spec) => handlers[spec.name]);
  for (const spec of crons) {
    const retry = { retryLimit: spec.retryLimit, retryDelay: retryDelaySeconds, retryBackoff: retryDelaySeconds > 0 };
    // pg-boss fixes a queue's policy at creation; one run at a time per cron.
    if (await boss.getQueue(spec.name)) await boss.updateQueue(spec.name, retry);
    else await boss.createQueue(spec.name, { policy: "singleton", ...retry });
  }
  const names = new Set<string>(ready.map((spec) => spec.name));
  for (const schedule of await boss.getSchedules()) {
    if (!names.has(schedule.name)) await boss.unschedule(schedule.name, schedule.key);
  }
  for (const spec of ready) {
    await boss.schedule(spec.name, spec.cron, { trigger: "cron" }, { tz: "UTC", missed: spec.missed });
    const handler = handlers[spec.name]!;
    const work = { includeMetadata: true as const, ...(pollingIntervalSeconds ? { pollingIntervalSeconds } : {}) };
    await boss.work<{ trigger?: string }, unknown, typeof work>(spec.name, work, async ([job]) => {
      if (job) await runCron(options, spec.name, handler, job);
    });
  }
  return crons.filter((spec) => !handlers[spec.name]);
}
