# Porting a Convex module

How a file of `gdgoc-web/convex/` becomes a module here. Modules keep Convex's logic and rewrite its database access
as Drizzle (decided on #2, 11 December 2026). The shared rules in `packages/shared` are imported as they are.

## Where it goes

- `src/modules/<name>/` holds the module: its functions (one file per Convex file, same function names), and its routes
  once #3 provides the route helper.
- Tables are already in `src/db/schema/`. Change one only with a migration (`bun run db:generate`) in the same PR.

## Functions

Each Convex `query`, `mutation`, `internalQuery` and `internalMutation` becomes a `query(...)` or `mutation(...)` from
`src/functions.ts`, with `internal: true` for the internal ones.

- **Arguments.** Convex's validators become TypeBox (`t` from `elysia`), checked before the handler runs:
  `v.string()` → `t.String()`, `v.number()` → `t.Number()`, `v.boolean()` → `t.Boolean()`, `v.optional(x)` →
  `t.Optional(x)`, `v.union(v.literal("a"), …)` → `t.Union([t.Literal("a"), …])`, `v.array(x)` → `t.Array(x)`,
  `v.object({…})` → `t.Object({…})`, `v.id("table")` → `t.String()`, `v.null()` → `t.Null()`.
- **The caller.** `ctx.auth.getUserIdentity()` → `ctx.identity` (null when signed out). Access helpers come from #6.
- **Queries** read one consistent snapshot, as Convex's did, and can't write.
- **Mutations** run in `write()`: serializable, retried on a conflict, so they may run more than once. Never call
  Discord, Ngonlenin, Voyage or send email inside one; do it after, or from a job (#5).
- **Actions** become plain async functions that call outside services and run `write()` steps.
- `ctx.scheduler.runAfter` and the crons become pg-boss jobs (#5).
- `Date.now()` inside a mutation is fine: Convex fixed it per run, and a retry here simply reads the clock again.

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
- `t.run(async (ctx) => ctx.db.insert("t", doc))` → `t.run((tx) => tx.insert(t).values(doc).returning())`.
- `t.withIdentity({ subject })`, `t.query(api.x.f, args)` and `t.mutation(...)` keep their shape, with the
  function itself in place of `api.x.f`.
- `vi.fn` → `mock` from `bun:test`. Fake timers → pass the time in, or `setSystemTime` from `bun:test`.
- Keep every case. A case that tested Convex itself (validator wording, OCC) becomes the same case against Postgres.

## Before the pull request

- `bun run check` and `bun test` pass; the module's Convex tests all have a counterpart.
- Shared rules are imported from `packages/shared`, never copied into the module.
- The pull request lists each Convex function and where it went, and any query that no longer scans a table.
