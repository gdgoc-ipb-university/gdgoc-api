import type { Db, Tx } from "./client";

// Every write runs here (gdgoc-web ADR 0025). Convex ran each mutation as a serializable transaction and retried it on
// a conflict, and today's rules lean on that: first blood, team size, one paid attempt. A SERIALIZABLE transaction
// retried on Postgres's serialization failure keeps those rules true without re-auditing each one.
//
// `work` can run more than once, so it must only touch the database: send email, call Discord or Ngonlenin, or
// publish a live notice from outside it, after `write()` returns (live notices go through pg_notify inside it, which
// Postgres only delivers on commit).

/** Tries before a conflict is given up and thrown, the first one included. */
export const WRITE_ATTEMPTS = 5;

// SQLSTATEs worth another try: serialization_failure and deadlock_detected.
const RETRYABLE: Record<string, true> = { "40001": true, "40P01": true };

/** Whether an error, or one it wraps, is a conflict another try can get past. */
export function isRetryable(error: unknown): boolean {
  let cause = error;
  for (let depth = 0; typeof cause === "object" && cause !== null && depth < 5; depth++) {
    // Bun's client puts the SQLSTATE in `errno` and its own class in `code`; node-postgres puts it in `code`.
    if ("errno" in cause && RETRYABLE[String(cause.errno)]) return true;
    if ("code" in cause && RETRYABLE[String(cause.code)]) return true;
    cause = "cause" in cause ? cause.cause : undefined;
  }
  return false;
}

export async function write<T>(db: Db, work: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction(work, { isolationLevel: "serializable" });
    } catch (error) {
      if (attempt >= WRITE_ATTEMPTS || !isRetryable(error)) throw error;
      // 10, 20, 40, 80 ms, each plus up to 10 ms of jitter, so two writers that collided don't collide again in step.
      await Bun.sleep(10 * 2 ** (attempt - 1) + Math.random() * 10);
    }
  }
}
