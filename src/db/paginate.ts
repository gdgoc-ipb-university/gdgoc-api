import { sql, type SQLWrapper } from "drizzle-orm";
import { t } from "elysia";
import { ApiError } from "../functions";

// Convex's `.paginate(opts)`, as gdgoc-web's `usePaginatedQuery` calls it: `paginationOpts: { numItems, cursor }` in,
// `{ page, isDone, continueCursor }` out. A cursor is the sort key of the last row a page read, so the next page starts
// right after it and never skips or repeats a row, whatever was written in between (keyset pagination).

/** Convex's `paginationOptsValidator`; `id` is what `usePaginatedQuery` adds to tell its pages apart. */
export const paginationOpts = t.Object({
  numItems: t.Number(), cursor: t.Union([t.String(), t.Null()]), id: t.Optional(t.Number()), endCursor: t.Optional(t.Union([t.String(), t.Null()])),
});

/** Rows a page reads at most, whatever the client asks. */
const maxItems = 1000;

export type Page<Row> = { page: Row[]; isDone: boolean; continueCursor: string };

const badCursor = () => new ApiError("INVALID_ARGUMENT", "Halaman ini tidak dikenali. Muat ulang halaman.", 400);

/** The sort key a cursor carries, or null for the first page. */
export function cursorKey(cursor: string | null): unknown[] | null {
  if (!cursor) return null;
  let key: unknown;
  try {
    key = JSON.parse(Buffer.from(cursor, "base64url").toString());
  } catch {
    throw badCursor();
  }
  if (!Array.isArray(key)) throw badCursor();
  return key;
}

/**
 * The rows after `key` in the order of `columns`, all ascending or all descending: one row comparison, which Postgres
 * answers from an index on the same columns.
 */
export function after(columns: SQLWrapper[], key: unknown[], direction: "asc" | "desc") {
  return sql`(${sql.join(columns, sql`, `)}) ${sql.raw(direction === "asc" ? ">" : "<")} (${sql.join(key.map((value) => sql`${value}`), sql`, `)})`;
}

/** How many rows to read for a page: one more than asked, to know whether it is the last. */
export const pageLimit = (numItems: number) => Math.min(Math.max(Math.floor(numItems), 1), maxItems) + 1;

/** A page from `rows` read with `pageLimit`, its cursor taken from the last row's sort key. */
export function toPage<Row>(rows: Row[], numItems: number, keyOf: (row: Row) => unknown[]): Page<Row> {
  const page = rows.slice(0, pageLimit(numItems) - 1);
  const last = page.at(-1);
  return { page, isDone: rows.length <= page.length, continueCursor: last ? Buffer.from(JSON.stringify(keyOf(last))).toString("base64url") : "" };
}
