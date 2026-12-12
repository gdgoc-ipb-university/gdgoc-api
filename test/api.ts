import type { Static, TSchema } from "@sinclair/typebox";
import type { PgBoss } from "pg-boss";
import type { Tx } from "../src/db/client";
import { write } from "../src/db/write";
import { type Action, type FunctionDeps, type Identity, type Mutation, type Query, runAction, runMutation, runQuery } from "../src/functions";
import { createBoss, createQueues } from "../src/jobs/worker";
import { testConfig } from "./config";
import { type TestDatabase, testDatabase } from "./db";

// The shape of convex-test, over the API's own functions, so a ported test keeps its structure: seed with `t.run`, call
// as a member with `t.withIdentity(...).query(...)`. Seeding is Drizzle (docs/PORTING.md, "Tests").

type Caller = {
  query<Args extends TSchema, Result>(fn: Query<Args, Result>, args: Static<Args>): Promise<Result>;
  mutation<Args extends TSchema, Result>(fn: Mutation<Args, Result>, args: Static<Args>): Promise<Result>;
  action<Args extends TSchema, Result>(fn: Action<Args, Result>, args: Static<Args>): Promise<Result>;
};

export type ApiTest = Caller & {
  /** Runs a worker handler or Better Auth hook against the same database and send-only queue as a member. */
  deps: FunctionDeps;
  config: ReturnType<typeof testConfig>;
  /** Seeds or inspects the database in one transaction, like convex-test's `t.run`. */
  run<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Calls as this account, like `t.withIdentity`. */
  withIdentity(identity: Identity): Caller;
  /** The database, for what `run` doesn't fit; its `drop` also stops the job queue. */
  database: TestDatabase;
  /** The jobs sent so far to one queue, oldest first, for a test of what a mutation scheduled. */
  sent(queue: string): Promise<Record<string, unknown>[]>;
};

/**
 * A fresh, migrated database and a caller over it, with the test configuration plus `env` (as Convex tests stubbed
 * environment variables); `await t.database.drop()` in `afterAll`. `queue` gives mutations `ctx.scheduler` on a
 * send-only pg-boss in the same database, with every queue created; nothing works the jobs.
 */
export async function apiTest(env: Record<string, string> = {}, { queue = false } = {}): Promise<ApiTest> {
  const database = await testDatabase();
  let boss: PgBoss | undefined;
  if (queue) {
    boss = createBoss(database.db.$client, { sendOnly: true });
    await boss.start();
    await createQueues(boss);
  }
  const deps = { db: database.db, config: testConfig(env), boss };
  const as = (identity: Identity | null): Caller => ({
    query: (fn, args) => runQuery(deps, identity, fn, args),
    mutation: (fn, args) => runMutation(deps, identity, fn, args),
    action: (fn, args) => runAction(deps, identity, fn, args),
  });
  return {
    ...as(null), deps, config: deps.config,
    run: (work) => write(database.db, work),
    withIdentity: (identity) => as(identity),
    database: {
      db: database.db,
      async drop() {
        await boss?.stop({ graceful: false, close: false });
        await database.drop();
      },
    },
    async sent(name) {
      const rows = await database.db.$client`select data from pgboss.job where name = ${name} order by created_on, id`;
      return rows.map(({ data }: { data: Record<string, unknown> }) => data);
    },
  };
}
