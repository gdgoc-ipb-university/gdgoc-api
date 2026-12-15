# Porting a Convex module

How a file of `gdgoc-web/convex/` becomes a module here. Modules keep Convex's logic and rewrite its database access
as Drizzle (decided on #2, 11 December 2026). The shared rules in `packages/shared` are imported as they are.

## Where it goes

- `src/modules/<name>/` holds the module: its functions (one file per Convex file, same function names) and its routes.
- Tables are already in `src/db/schema/`. Change one only with a migration (`bun run db:generate`) in the same PR.

## Functions

Each Convex `query`, `mutation`, `internalQuery` and `internalMutation` becomes a `query(...)` or `mutation(...)` from
`src/functions.ts`, with `internal: true` for the internal ones.

- **Arguments.** Convex's validators become TypeBox (`t` from `elysia`), checked before the handler runs:
  `v.string()` → `t.String()`, `v.number()` → `t.Number()`, `v.boolean()` → `t.Boolean()`, `v.optional(x)` →
  `t.Optional(x)`, `v.union(v.literal("a"), …)` → `t.Union([t.Literal("a"), …])`, `v.array(x)` → `t.Array(x)`,
  `v.object({…})` → `t.Object({…})`, `v.id("table")` → `t.String()`, `v.null()` → `t.Null()`.
- **The caller.** `ctx.auth.getUserIdentity()` → `ctx.identity` (null when signed out). Access helpers come from #6.
- **Settings.** `process.env.X` → `ctx.config.x`. Add the variable to `src/config.ts` and the README's table, so a
  missing one stops the API at startup instead of failing one request.
- **Refusals.** `throw new ConvexError({ code, message })` → `throw new ApiError(code, message, status)` from
  `src/functions.ts`, with the status that says why: 403 not allowed, 404 not found, 409 a conflict such as a full
  team, 400 otherwise. Keep the code and the Indonesian message. Any other error answers 500 and its message stays in
  the log.
- **Queries** read one consistent snapshot, as Convex's did, and can't write.
- **Mutations** run in `write()`: serializable, retried on a conflict, so they may run more than once. Never call
  Discord, Ngonlenin, Voyage or send email inside one; do it after, or from a job (#5).
  A caller whose session has a live view-as row gets `403 VIEW_AS_READ_ONLY` before any mutation handler runs, even
  if the target is gone or the caller lost permission to view it. Queries stay readable. Register module routes with
  `serve`; the route coverage test rejects raw handlers that bypass the function runner.
- **Actions** become `action({ args, handler })`: no `db`, so a call to an outside service (R2, Discord) never holds a
  transaction open; `ctx.runQuery` and `ctx.runMutation` run functions as the caller, each in its own transaction. A
  served action needs the site's or the league's `Origin` like a mutation, and is refused before it starts during a
  view. An `internalAction` that only a job runs becomes the job's handler (`src/jobs/handlers.ts`).
- `ctx.scheduler` stays in mutations (`src/jobs/scheduler.ts`): `runAfter(delayMs, name, data)`, `runAt`, `state` and
  `cancel` run in the mutation's transaction, so a job exists only if the mutation commits. A job id is a pg-boss id;
  store its queue name with it. A one-off job gets a row in `src/jobs/queues.ts`, a cron keeps its row in
  `src/jobs/schedule.ts`, and either registers its handler in `src/jobs/handlers.ts` (a `JobHandler` that runs the
  module's functions with `runMutation`). The "Cron handlers" CI check turns green once every cron has one.
- `Date.now()` inside a mutation is fine: Convex fixed it per run, and a retry here simply reads the clock again.

## Routes

Each public function is served as `POST /<module>/<name>`, its arguments the JSON body, with `serve` from
`src/routes.ts`. Declare them one by one, so Eden Treaty in gdgoc-web keeps each one's types:

```ts
export const leagueRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/league" })
  .post("/mine", serve(deps, mine), { body: mine.args, detail: { tags: ["League"] } })
  .post("/register", serve(deps, register), { body: register.args, detail: { tags: ["League"] } });
```

Then `.use(leagueRoutes(deps))` in `src/app.ts`; `src/auth/functions.ts` is the example. Internal functions get no
route. The caller comes from the session cookie. A mutation needs the request's `Origin` to be the site or the league,
so gdgoc-web's server sends the site's origin when it calls for a member. Every answer is JSON, `null` included, and
every error is `{ code, message }`, plus `fields` (the message per field) when a form's refusal names them, as
Convex's `ConvexError({ code, message, fields })` did. A refusal Convex threw as a bare message gets a code of its own.

A function that returned a Convex document returns the row as it is: `id` and `creationTime` in place of `_id` and
`_creationTime`, and `null` for a field the document left out. gdgoc-web reads optional fields with `?.`, `??` or `||`,
so `null` reads as the missing field did.

## Database calls

| Convex | Drizzle |
| --- | --- |
| `ctx.db.get(id)` | `unique(await db.select().from(t).where(eq(t.id, id)).limit(2), "…")` |
| `.withIndex("by_x", (q) => q.eq("a", 1).gt("b", 2))` | `.where(and(eq(t.a, 1), gt(t.b, 2)))`, ordered as the index (below) |
| `.collect()`, `.take(n)`, `.first()` | the select, `.limit(n)`, `.limit(1)` |
| `.unique()` | `unique(await ….limit(2), "what")` from `src/db/unique.ts` |
| `.order("desc")` | every index column `desc`, then `creation_time desc` |
| `.filter(...)` | a condition in `.where(...)`, now done by Postgres |
| `ctx.db.insert("t", doc)` | `await db.insert(t).values(doc).returning({ id: t.id })` |
| `ctx.db.patch(id, fields)` | `db.update(t).set(fields).where(eq(t.id, id))`; a field patched to `undefined` is set to `null` |
| `ctx.db.replace(id, doc)` | an update that sets every column, `null` for the ones the doc leaves out |
| `ctx.db.delete(id)` | `db.delete(t).where(eq(t.id, id))` |
| `.withSearchIndex("search_name", (q) => q.search("fullName", text))` | `sql\`to_tsvector('simple', ${t.fullName}) @@ to_tsquery('simple', ${prefix})\`` with each word as `word:*`, after stripping the characters tsquery reads as operators |
| `ctx.vectorSearch(...)` | `.orderBy(cosineDistance(t.embedding, vector)).limit(n)` |
| `.paginate(opts)` | keyset pagination on the index columns plus `creation_time` and `id`, so a page never skips or repeats a row |

**Index order.** Convex returns rows in index order and code relies on it: first, latest, pages, ties. Order every
query the way its index is built. Ascending is each index column with `NULLS FIRST` for optional ones (Convex sorted a
missing value first), then `creation_time`. Descending is all of them `desc` (`NULLS LAST`). Without an `orderBy`,
Postgres gives no order at all.

**Full scans.** A Convex `.collect()` over a growing table is usually what made a page slow (#471, #624 in gdgoc-web).
When porting one, prefer a count, a `limit` or an aggregate in SQL, and say so in the pull request.

## Files

Convex storage ids (`v.id("_storage")`) become R2 keys with presigned upload and download URLs, as the league's files
already work. The conversion (#16) copies the objects.

## Tests

Port the Convex test file next to the module, case by case:

- `convexTest(schema, modules)` → `const t = await apiTest()` from `test/api.ts`, with `afterAll(() => t.database.drop())`.
  `vi.stubEnv` → `apiTest({ NAME: "value" })`, which builds `ctx.config` from the test configuration plus those.
- `t.run(async (ctx) => ctx.db.insert("t", doc))` → `t.run((tx) => tx.insert(t).values(doc).returning())`.
- `t.withIdentity({ subject })`, `t.query(api.x.f, args)` and `t.mutation(...)` keep their shape, with the
  function itself in place of `api.x.f`.
- `vi.fn` → `mock` from `bun:test`. Fake timers → pass the time in, or `setSystemTime` from `bun:test`.
- Keep every case. A case that tested Convex itself (validator wording, OCC) becomes the same case against Postgres.

## Before the pull request

- `bun run check` and `bun test` pass; the module's Convex tests all have a counterpart.
- Shared rules are imported from `packages/shared`, never copied into the module.
- The pull request lists each Convex function and where it went, and any query that no longer scans a table.
