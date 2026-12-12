import { sql } from "drizzle-orm";
import { fromDrizzle, type PgBoss } from "pg-boss";
import type { Tx } from "../db/client";
import type { JobName } from "./queues";

/** Convex's scheduled-function states, which code reading a job's state keeps checking against. */
export type JobState = "pending" | "inProgress" | "success" | "failed" | "canceled";

const states: Record<string, JobState> = {
  created: "pending", retry: "pending", active: "inProgress", completed: "success", failed: "failed", cancelled: "canceled",
};

/**
 * `ctx.scheduler` in a mutation. Every call runs in the mutation's own serializable transaction, as Convex's did: a job
 * exists only if the mutation commits, and a retried attempt leaves no stray job behind. A job id is a pg-boss id;
 * keep it with its queue name, which `state` and `cancel` need.
 */
export type Scheduler = {
  runAfter(delayMs: number, name: JobName, data?: Record<string, unknown>): Promise<string>;
  runAt(at: number, name: JobName, data?: Record<string, unknown>): Promise<string>;
  /** Null once pg-boss's retention has deleted the job, as Convex's system table forgot old ones. */
  state(name: JobName, id: string): Promise<JobState | null>;
  /** For coalescing changes without prematurely replacing a scheduled retry. */
  details(name: JobName, id: string): Promise<{ id: string; state: JobState; scheduledTime: number; data: Record<string, unknown> } | null>;
  /** Cancels a job not yet finished; a finished one stays as it was. */
  cancel(name: JobName, id: string): Promise<void>;
};

export function schedulerFor(boss: PgBoss | undefined, tx: Tx): Scheduler {
  const queue = () => {
    if (!boss) throw new Error("No job queue in this process: pass `boss` in FunctionDeps (src/index.ts, src/worker.ts).");
    return boss;
  };
  const db = fromDrizzle(tx, sql);
  // A converted row can still name a Convex scheduled function. It has no corresponding pg-boss UUID.
  const lookup = (name: JobName, id: string) => /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)
    ? queue().getJobById<Record<string, unknown>>(name, id, { db }) : null;
  async function send(name: JobName, data: Record<string, unknown>, at: number) {
    const id = await queue().send(name, { ...data, trigger: "job" }, { db, startAfter: new Date(Math.max(at, Date.now())) });
    if (!id) throw new Error(`pg-boss did not accept a job for ${name}`);
    return id;
  }
  return {
    runAfter: (delayMs, name, data = {}) => send(name, data, Date.now() + delayMs),
    runAt: (at, name, data = {}) => send(name, data, at),
    async state(name, id) {
      const job = await lookup(name, id);
      return job ? states[job.state] ?? null : null;
    },
    async details(name, id) {
      const job = await lookup(name, id);
      const state = job && states[job.state];
      return job && state ? { id, state, scheduledTime: job.startAfter.getTime(), data: job.data } : null;
    },
    async cancel(name, id) {
      await queue().cancel(name, id, { db });
    },
  };
}
