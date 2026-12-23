import { DrizzleQueryError } from "drizzle-orm/errors";
import {
  type Action, ApiError, ArgumentError, type FunctionDeps, type Identity, type Mutation, type Query, runAction, runMutation, runQuery,
} from "./functions";

// How a module serves its functions (docs/PORTING.md): each public one is `POST /<module>/<name>` with its arguments as
// the JSON body, declared one by one so Eden Treaty in gdgoc-web keeps their exact types:
//
//   new Elysia({ prefix: "/league" }).post("/mine", serve(deps, mine), { body: mine.args })

/** What serving functions needs: running them, and who the request comes from. */
export type RouteDeps = FunctionDeps & { identityOf(request: Request): Promise<Identity | null> };

// Only serve can register a handler. The route-coverage test inspects the assembled app without calling any handlers.
const servedHandlers = new WeakMap<object, Query | Mutation | Action>();

export function isServedHandler(handler: unknown): boolean {
  return servedFunction(handler) !== undefined;
}

/** The function a served route runs, so tests can tell its kind and arguments; undefined for any other handler. */
export function servedFunction(handler: unknown): Query | Mutation | Action | undefined {
  return typeof handler === "function" ? servedHandlers.get(handler) : undefined;
}

/**
 * The handler for one function. The caller's identity comes from the Better Auth session cookie. A mutation or an action
 * also needs the request to come from the site or the league: Convex sent a token in a header, which a page elsewhere
 * can't make the browser send, while a cookie is sent by itself. Better Auth's cookies are SameSite=Lax, which stops
 * cross-site posts; the origin check also stops another subdomain of gdgocipb.com. gdgoc-web's server, calling for a
 * member, sends the site's origin.
 */
export function serve<Args extends Query["args"], Result>(deps: RouteDeps, fn: Query<Args, Result> | Mutation<Args, Result> | Action<Args, Result>) {
  if (fn.visibility === "internal") throw new Error("Internal functions have no route.");
  const trusted = [new URL(deps.config.siteUrl).origin, ...(deps.config.leagueUrl ? [new URL(deps.config.leagueUrl).origin] : [])];
  const handler = async ({ body, request }: { body: unknown; request: Request }): Promise<Result> => {
    // The complete body has arrived. Never use client time, headers alone, or the end of identity lookup.
    const receivedAt = Date.now();
    if (fn.kind !== "query" && !trusted.includes(request.headers.get("origin") ?? "")) {
      throw new ApiError("ORIGIN_REFUSED", "Permintaan ini harus datang dari situs GDGoC IPB.", 403);
    }
    const identity = await deps.identityOf(request);
    if (fn.kind === "query") return runQuery(deps, identity, fn, body);
    return fn.kind === "mutation" ? runMutation(deps, identity, fn, body, receivedAt) : runAction(deps, identity, fn, body, receivedAt);
  };
  servedHandlers.set(handler, fn as Query | Mutation | Action);
  return handler;
}

/**
 * A failed query as the log keeps it: the statement and Postgres's code, never the values. Drizzle writes the values into
 * its message, and Postgres quotes the row in a constraint's detail; either could be the text of someone's DM.
 */
function withoutValues(error: unknown) {
  if (!(error instanceof DrizzleQueryError)) return error;
  const cause = error.cause as { errno?: unknown; code?: unknown; constraint?: unknown } | undefined;
  return { query: error.query, code: cause?.errno ?? cause?.code, constraint: cause?.constraint };
}

/**
 * One shape for every error a route answers: `{ code, message }`, with the message in Indonesian when a member reads it,
 * and `fields` when a form's refusal names the fields at fault.
 */
export function errorAnswer(error: unknown, elysiaCode: string | number) {
  if (error instanceof ApiError) {
    return { status: error.status, body: { code: error.code, message: error.message, ...(error.fields ? { fields: error.fields } : {}) } };
  }
  if (error instanceof ArgumentError || elysiaCode === "VALIDATION" || elysiaCode === "PARSE") {
    return { status: 400, body: { code: "INVALID_ARGUMENT", message: "Data yang dikirim tidak sesuai." } };
  }
  if (elysiaCode === "NOT_FOUND") return { status: 404, body: { code: "NOT_FOUND", message: "Tidak ditemukan." } };
  console.error("Unhandled error in a route:", withoutValues(error));
  return { status: 500, body: { code: "INTERNAL", message: "Terjadi kesalahan. Coba lagi sebentar lagi." } };
}
