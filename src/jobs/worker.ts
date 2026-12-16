import type { SQL } from "bun";
import { fromBunSql, PgBoss } from "pg-boss";
import type { FunctionDeps } from "../functions";
import type { JobAlert } from "./alerts";
import { type JobHandler, jobHandlers } from "./handlers";
import { jobs as jobTable, type JobSpec } from "./queues";
import { crons as cronTable, type CronSpec } from "./schedule";
import { cronsPaused } from "./switch";

/** pg-boss's tables live apart from the app's, in a schema of their own that it creates and migrates. */
export const QUEUE_SCHEMA = "pgboss";

/**
 * pg-boss on Bun's own driver. The caller keeps the client and closes it after `stop()`. The API only sends jobs, so it
 * passes `sendOnly`: no schedule pass and no maintenance, which the worker does.
 */
export const createBoss = (client: SQL, { sendOnly = false } = {}) =>
  new PgBoss({ db: fromBunSql(client), schema: QUEUE_SCHEMA, ...(sendOnly ? { schedule: false, supervise: false } : {}) });

/** How a run ended, for the log and for tests to wait on. */
export type RunEvent = { name: string; outcome: "done" | "skipped" | "failed" };

type WorkerOptions = {
  deps: FunctionDeps;
  alert: JobAlert;
  crons?: readonly CronSpec[];
  jobs?: readonly JobSpec[];
  handlers?: Partial<Record<string, JobHandler>>;
  onRun?: (event: RunEvent) => void;
  pollingIntervalSeconds?: number;
  /** The first retry's delay; later ones back off from it. Tests pass 0. */
  retryDelaySeconds?: number;
};

type Run = { id?: string; data: Record<string, unknown> | null; retryCount: number; retryLimit: number; signal: AbortSignal };

/**
 * One run of a job. On a cron's queue, a run does nothing while crons are paused, so the switch needs no restart; that
 * covers the schedule's runs and a cron's own continuations, but not a run sent by hand (`manual`). One-off jobs are
 * never paused. The last failed try posts an alert before pg-boss marks the job failed.
 */
export async function runJob(
  { deps, alert, onRun }: Pick<WorkerOptions, "deps" | "alert" | "onRun">, name: string, handler: JobHandler, job: Run, cron: boolean,
) {
  const { trigger, ...data } = job.data ?? {};
  if (cron && trigger !== "manual" && await cronsPaused(deps.db)) {
    console.log(`Cron ${name} skipped: crons are paused`);
    onRun?.({ name, outcome: "skipped" });
    return;
  }
  try {
    await handler({ ...deps, signal: job.signal, jobId: job.id, alert }, data);
    onRun?.({ name, outcome: "done" });
  } catch (error) {
    if (job.retryCount >= job.retryLimit) await alert(name, error, job.retryCount + 1);
    onRun?.({ name, outcome: "failed" });
    throw error;
  }
}

type QueueOptions = Pick<WorkerOptions, "crons" | "jobs" | "retryDelaySeconds">;

/**
 * A queue per cron and one-off job, created or brought up to date. The worker and the API both run it at start, so a
 * send never finds its queue missing; pg-boss creates a queue under a lock and skips one that exists.
 */
export async function createQueues(boss: PgBoss, { crons = cronTable, jobs = jobTable, retryDelaySeconds = 30 }: QueueOptions = {}) {
  const queues = [...crons.map((spec) => ({ spec, cron: true })), ...jobs.map((spec) => ({ spec, cron: false }))];
  for (const { spec, cron } of queues) {
    const retry = { retryLimit: spec.retryLimit, retryDelay: retryDelaySeconds, retryBackoff: retryDelaySeconds > 0,
      ...((spec.name === "leagueUploads.verify" || spec.name === "leagueSubmissions.finish") && { expireInSeconds: 120 }) };
    // pg-boss fixes a queue's policy at creation: a cron runs once at a time, one-off jobs (one per record) side by side.
    if (await boss.getQueue(spec.name)) await boss.updateQueue(spec.name, retry);
    else await boss.createQueue(spec.name, { policy: cron ? "singleton" : "standard", ...retry });
  }
  return queues;
}

/**
 * Creates the queues, schedules the crons with a handler, unschedules any other schedule, and works every queue with a
 * handler: a cron one run at a time, one-off jobs side by side. Returns the crons left out for want of a handler.
 */
export async function startWorker(boss: PgBoss, options: WorkerOptions) {
  const { crons = cronTable, pollingIntervalSeconds } = options;
  const handlers: Partial<Record<string, JobHandler>> = options.handlers ?? jobHandlers;
  const queues = await createQueues(boss, options);
  const scheduled = new Set<string>(crons.filter((spec) => handlers[spec.name]).map((spec) => spec.name));
  for (const schedule of await boss.getSchedules()) {
    if (!scheduled.has(schedule.name)) await boss.unschedule(schedule.name, schedule.key);
  }
  for (const spec of crons) {
    if (scheduled.has(spec.name)) await boss.schedule(spec.name, spec.cron, { trigger: "cron" }, { tz: "UTC", missed: spec.missed });
  }
  const work = { includeMetadata: true as const, ...(pollingIntervalSeconds ? { pollingIntervalSeconds } : {}) };
  for (const { spec, cron } of queues) {
    const handler = handlers[spec.name];
    if (!handler) continue;
    const settings = spec.name === "leagueUploads.verify"
      ? { ...work, localConcurrency: options.deps.config.leagueVerificationConcurrency, pollingIntervalSeconds: pollingIntervalSeconds ?? 0.5 }
      : work;
    await boss.work<Record<string, unknown>, unknown, typeof work>(spec.name, settings, async ([job]) => {
      if (job) await runJob(options, spec.name, handler, job, cron);
    });
  }
  return crons.filter((spec) => !handlers[spec.name]);
}
