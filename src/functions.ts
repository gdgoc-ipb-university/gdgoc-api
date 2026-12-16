import type { Static, TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { PgBoss } from "pg-boss";
import type { Config } from "./config";
import type { Db, Tx } from "./db/client";
import { write } from "./db/write";
import { type Scheduler, schedulerFor } from "./jobs/scheduler";
import { activeSessionView } from "./modules/access/session-view";
import { stopSessionView } from "./modules/access/view-end";
import { isFileDownload } from "./modules/league/downloads";

// What a ported Convex function becomes (docs/PORTING.md). A module defines its queries, mutations and actions here,
// with the same argument validators Convex had; routes (from #3) and the test helper run them the same way, so a test
// exercises exactly what a request does.

/** Who is calling, from the Better Auth session (#3). Null when signed out, and for the system (jobs, webhooks). */
export type Identity = { subject: string; sessionId?: string; email?: string; emailVerified?: boolean; name?: string };

/**
 * What every function sees. `config` stands in for Convex's `process.env`: every variable is checked at startup
 * (src/config.ts), so a handler never reads one that might be missing.
 */
type BaseCtx = { db: Tx; identity: Identity | null; config: Config };
/** A query reads one consistent snapshot, as a Convex query did; `db` refuses writes. */
export type QueryCtx = BaseCtx;
/**
 * A mutation runs inside `write()`: serializable, retried on conflict, so it may run more than once. `scheduler` sends
 * jobs in the same transaction (src/jobs/scheduler.ts).
 */
export type MutationCtx = BaseCtx & { scheduler: Scheduler; readonly receivedAt: number };

/**
 * An action may call outside services (R2, Discord), which no transaction may wait on, so it has no `db`: it runs
 * queries and mutations, each in its own transaction, as the caller, as Convex's `ctx.runQuery` and `ctx.runMutation`.
 */
export type ActionCtx = {
  identity: Identity | null; config: Config; readonly receivedAt: number;
  runQuery<Args extends TSchema, Result>(fn: Query<Args, Result>, args: Static<Args>): Promise<Result>;
  runMutation<Args extends TSchema, Result>(fn: Mutation<Args, Result>, args: Static<Args>): Promise<Result>;
};

/** What running a function needs; `boss` is the job queue, without which `ctx.scheduler` refuses. */
export type FunctionDeps = { db: Db; config: Config; boss?: PgBoss };

/** `internal` functions are for jobs and other functions only; no route serves them, like Convex's internal ones. */
type Visibility = "public" | "internal";

export type Query<Args extends TSchema = TSchema, Result = unknown> = {
  kind: "query"; visibility: Visibility; args: Args; handler: (ctx: QueryCtx, args: Static<Args>) => Promise<Result>;
};
export type Mutation<Args extends TSchema = TSchema, Result = unknown> = {
  kind: "mutation"; visibility: Visibility; args: Args; handler: (ctx: MutationCtx, args: Static<Args>) => Promise<Result>;
};
export type Action<Args extends TSchema = TSchema, Result = unknown> = {
  kind: "action"; visibility: Visibility; args: Args; handler: (ctx: ActionCtx, args: Static<Args>) => Promise<Result>;
};

type Definition<Ctx, Args extends TSchema, Result> = {
  args: Args; handler: (ctx: Ctx, args: Static<Args>) => Promise<Result>; internal?: boolean;
};

/**
 * Refuses argument names the validator doesn't list, as Convex's `v.object` did. Elysia closes a route's body schema in
 * place when the route is built (`additionalProperties: false`), and the route's schema is the function's own, so
 * without this a function called directly (tests, the worker) refused unknown names only once its route existed.
 */
function closed<Args extends TSchema>(args: Args) {
  if (args.type === "object" && !("additionalProperties" in args)) Object.assign(args, { additionalProperties: false });
  return args;
}

export function query<Args extends TSchema, Result>(definition: Definition<QueryCtx, Args, Result>): Query<Args, Result> {
  return { kind: "query", visibility: definition.internal ? "internal" : "public", args: closed(definition.args), handler: definition.handler };
}

export function mutation<Args extends TSchema, Result>(definition: Definition<MutationCtx, Args, Result>): Mutation<Args, Result> {
  return { kind: "mutation", visibility: definition.internal ? "internal" : "public", args: closed(definition.args), handler: definition.handler };
}

/** Arguments that don't match the function's validator; routes answer 400 with the message. */
export class ArgumentError extends Error {}

/**
 * A refusal the member should read, as Convex's `ConvexError({ code, message, fields })` was: routes answer `status`
 * with the code, the Indonesian message and, for a form, the message per field. Any other error is a 500 and its
 * message stays in the log.
 */
export class ApiError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400, readonly fields?: Partial<Record<string, string>>) {
    super(message);
  }
}

function checkArgs<Args extends TSchema>(schema: Args, args: unknown): Static<Args> {
  if (Value.Check(schema, args)) return args;
  const first = Value.Errors(schema, args).First();
  throw new ArgumentError(`Invalid argument${first?.path ? ` at ${first.path}` : ""}: ${first?.message ?? "does not match"}`);
}

export async function runQuery<Args extends TSchema, Result>(
  { db, config }: FunctionDeps, identity: Identity | null, fn: Query<Args, Result>, args: unknown,
): Promise<Result> {
  const checked = checkArgs(fn.args, args);
  return db.transaction((tx) => fn.handler({ db: tx, identity, config }, checked), { isolationLevel: "repeatable read", accessMode: "read only" });
}

export const viewReadOnly = () => new ApiError("VIEW_AS_READ_ONLY", "Hanya baca: kamu sedang melihat situs sebagai orang lain. Tekan “Selesai” di atas untuk kembali ke akunmu.", 403);

export async function runMutation<Args extends TSchema, Result>(
  { db, config, boss }: FunctionDeps, identity: Identity | null, fn: Mutation<Args, Result>, args: unknown, receivedAt = Date.now(),
): Promise<Result> {
  const checked = checkArgs(fn.args, args);
  return write(db, async (tx) => {
    // The stop handler is session-owned. Only the three concrete downloads may authorize and audit a file open.
    if (identity?.sessionId && !Object.is(fn.handler, stopSessionView) && !isFileDownload(fn) && await activeSessionView(tx, identity.sessionId)) {
      throw viewReadOnly();
    }
    return fn.handler({ db: tx, identity, config, receivedAt, scheduler: schedulerFor(boss, tx) }, checked);
  });
}

export function action<Args extends TSchema, Result>(definition: Definition<ActionCtx, Args, Result>): Action<Args, Result> {
  return { kind: "action", visibility: definition.internal ? "internal" : "public", args: closed(definition.args), handler: definition.handler };
}

/** Only the three file opens may run during a view; their access mutations authorize and audit the viewed account. */
export async function runAction<Args extends TSchema, Result>(
  deps: FunctionDeps, identity: Identity | null, fn: Action<Args, Result>, args: unknown, receivedAt = Date.now(),
): Promise<Result> {
  const checked = checkArgs(fn.args, args);
  const session = identity?.sessionId;
  if (session && !isFileDownload(fn) && await deps.db.transaction((tx) => activeSessionView(tx, session), { accessMode: "read only" })) throw viewReadOnly();
  return fn.handler({
    identity, config: deps.config, receivedAt,
    runQuery: (read, readArgs) => runQuery(deps, identity, read, readArgs),
    runMutation: (write, writeArgs) => runMutation(deps, identity, write, writeArgs, receivedAt),
  }, checked);
}
