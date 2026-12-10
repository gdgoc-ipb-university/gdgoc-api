import type { Static, TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { Db, Tx } from "./db/client";
import { write } from "./db/write";

// What a ported Convex function becomes (docs/PORTING.md). A module defines its queries and mutations here, with the
// same argument validators Convex had; routes (from #3) and the test helper run them the same way, so a test exercises
// exactly what a request does.

/** Who is calling, from the Better Auth session (#3). Null when signed out, and for the system (jobs, webhooks). */
export type Identity = { subject: string; sessionId?: string; email?: string; name?: string };

/** A query reads one consistent snapshot, as a Convex query did; `db` refuses writes. */
export type QueryCtx = { db: Tx; identity: Identity | null };
/** A mutation runs inside `write()`: serializable, retried on conflict, so it may run more than once. */
export type MutationCtx = { db: Tx; identity: Identity | null };

/** `internal` functions are for jobs and other functions only; no route serves them, like Convex's internal ones. */
type Visibility = "public" | "internal";

export type Query<Args extends TSchema = TSchema, Result = unknown> = {
  kind: "query"; visibility: Visibility; args: Args; handler: (ctx: QueryCtx, args: Static<Args>) => Promise<Result>;
};
export type Mutation<Args extends TSchema = TSchema, Result = unknown> = {
  kind: "mutation"; visibility: Visibility; args: Args; handler: (ctx: MutationCtx, args: Static<Args>) => Promise<Result>;
};

type Definition<Ctx, Args extends TSchema, Result> = {
  args: Args; handler: (ctx: Ctx, args: Static<Args>) => Promise<Result>; internal?: boolean;
};

export function query<Args extends TSchema, Result>(definition: Definition<QueryCtx, Args, Result>): Query<Args, Result> {
  return { kind: "query", visibility: definition.internal ? "internal" : "public", args: definition.args, handler: definition.handler };
}

export function mutation<Args extends TSchema, Result>(definition: Definition<MutationCtx, Args, Result>): Mutation<Args, Result> {
  return { kind: "mutation", visibility: definition.internal ? "internal" : "public", args: definition.args, handler: definition.handler };
}

/** Arguments that don't match the function's validator; routes answer 400 with the message. */
export class ArgumentError extends Error {}

function checkArgs<Args extends TSchema>(schema: Args, args: unknown): Static<Args> {
  if (Value.Check(schema, args)) return args;
  const first = Value.Errors(schema, args).First();
  throw new ArgumentError(`Invalid argument${first?.path ? ` at ${first.path}` : ""}: ${first?.message ?? "does not match"}`);
}

export async function runQuery<Args extends TSchema, Result>(
  db: Db, identity: Identity | null, fn: Query<Args, Result>, args: unknown,
): Promise<Result> {
  const checked = checkArgs(fn.args, args);
  return db.transaction((tx) => fn.handler({ db: tx, identity }, checked), { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function runMutation<Args extends TSchema, Result>(
  db: Db, identity: Identity | null, fn: Mutation<Args, Result>, args: unknown,
): Promise<Result> {
  const checked = checkArgs(fn.args, args);
  return write(db, (tx) => fn.handler({ db: tx, identity }, checked));
}
