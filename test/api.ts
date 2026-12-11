import type { Static, TSchema } from "@sinclair/typebox";
import type { Tx } from "../src/db/client";
import { write } from "../src/db/write";
import { type Identity, type Mutation, type Query, runMutation, runQuery } from "../src/functions";
import { testConfig } from "./config";
import { type TestDatabase, testDatabase } from "./db";

// The shape of convex-test, over the API's own functions, so a ported test keeps its structure: seed with `t.run`, call
// as a member with `t.withIdentity(...).query(...)`. Seeding is Drizzle (docs/PORTING.md, "Tests").

type Caller = {
  query<Args extends TSchema, Result>(fn: Query<Args, Result>, args: Static<Args>): Promise<Result>;
  mutation<Args extends TSchema, Result>(fn: Mutation<Args, Result>, args: Static<Args>): Promise<Result>;
};

export type ApiTest = Caller & {
  /** Seeds or inspects the database in one transaction, like convex-test's `t.run`. */
  run<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Calls as this account, like `t.withIdentity`. */
  withIdentity(identity: Identity): Caller;
  /** The database, for what `run` doesn't fit. */
  database: TestDatabase;
};

/**
 * A fresh, migrated database and a caller over it, with the test configuration plus `env` (as Convex tests stubbed
 * environment variables); `await t.database.drop()` in `afterAll`.
 */
export async function apiTest(env: Record<string, string> = {}): Promise<ApiTest> {
  const database = await testDatabase();
  const deps = { db: database.db, config: testConfig(env) };
  const as = (identity: Identity | null): Caller => ({
    query: (fn, args) => runQuery(deps, identity, fn, args),
    mutation: (fn, args) => runMutation(deps, identity, fn, args),
  });
  return {
    ...as(null),
    run: (work) => write(database.db, work),
    withIdentity: (identity) => as(identity),
    database,
  };
}
