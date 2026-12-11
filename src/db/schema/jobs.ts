import { boolean, doublePrecision, pgTable, text } from "drizzle-orm/pg-core";

// The worker's own state (#5). pg-boss keeps its jobs and schedules in the `pgboss` schema, which it creates itself.

/**
 * Switches the worker reads on every run, so flipping one needs no restart: `crons` pauses every scheduled run during
 * the move between backends (gdgoc-web#643). A missing row means off.
 */
export const workerSwitches = pgTable("worker_switches", {
  name: text().primaryKey(),
  on: boolean().notNull(),
  reason: text(),
  changedBy: text().notNull(),
  changedAt: doublePrecision().notNull(),
});
