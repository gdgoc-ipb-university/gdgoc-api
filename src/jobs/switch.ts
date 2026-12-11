import { eq } from "drizzle-orm";
import type { Db, Tx } from "../db/client";
import { workerSwitches } from "../db/schema/jobs";

/** Whether scheduled runs are paused now; read on every run, so no restart is needed. */
export async function cronsPaused(db: Db | Tx) {
  const [row] = await db.select({ on: workerSwitches.on }).from(workerSwitches).where(eq(workerSwitches.name, "crons"));
  return row?.on ?? false;
}

export async function setCronsPaused(db: Db | Tx, on: boolean, changedBy: string, reason: string | null = null) {
  const row = { on, reason, changedBy, changedAt: Date.now() };
  await db.insert(workerSwitches).values({ name: "crons", ...row }).onConflictDoUpdate({ target: workerSwitches.name, set: row });
}
