import { sql } from "drizzle-orm";
import { type AnyPgColumn, check, customType, doublePrecision, type ExtraConfigColumn, index, text } from "drizzle-orm/pg-core";
import { rowId } from "../id";

// How a Convex table becomes a Postgres one (mapping table on #2). The helpers keep all 63 tables to the same rules.

// Bun serializes JSONB parameters itself. Let it write the object or array once, but still read
// JSON strings written by Drizzle's jsonb() on Bun before this mapping was used.
export const jsonObject = customType<{ data: object; driverData: object | string }>({
  dataType: () => "jsonb",
  toDriver: (value) => value,
  fromDriver: (value) => typeof value === "string" ? JSON.parse(value) : value,
});

/** Every table's first two columns, as Convex had them: `_id` and `_creationTime` (ms, a float like every number). */
export const system = (table: string) => ({
  id: text().primaryKey().$defaultFn(() => rowId(table)),
  creationTime: doublePrecision().notNull().$defaultFn(() => Date.now()),
});

/**
 * A Convex index: `<table>_<name>` on its fields, then `creation_time`, which Convex orders every index by last, so
 * ties and pages come out in the same order. Not unique: uniqueness was the code's job, and `write()` still keeps it.
 * Convex sorts a missing value before every other, and code relies on it (`by_status_due` reads tasks without a
 * deadline as the range before the dated ones), so an optional field is indexed NULLS FIRST; queries that walk such
 * an index order it the same way.
 */
export function convexIndex(
  table: string, name: string, t: { creationTime: ExtraConfigColumn }, first: ExtraConfigColumn, ...rest: ExtraConfigColumn[]
) {
  const [head, ...tail] = [first, ...rest].map((column) => (column.notNull ? column : column.asc().nullsFirst()));
  return index(`${table}_${name}`).on(head!, ...tail, t.creationTime);
}

/** A Convex search index: full text with the `simple` configuration (no stemming), as Convex's search had none. */
export function searchIndex(table: string, name: string, column: AnyPgColumn) {
  return index(`${table}_${name}`).using("gin", sql`to_tsvector('simple', ${column})`);
}

/**
 * Convex refused any value outside a union of literals; this CHECK refuses it too. NULL passes, for optional fields.
 * The values are this repository's own constants, inlined because a constraint can't take parameters.
 */
export function oneOf(table: string, column: AnyPgColumn & { name: string }, values: readonly (string | number)[]) {
  return check(`${table}_${snakeName(column)}_values`, sql`${column} in (${sql.raw(literals(values))})`);
}

/** The same for an array of literals (`v.array(union)`): every element must be one of the values. */
export function everyOf(table: string, column: AnyPgColumn & { name: string }, values: readonly string[]) {
  return check(`${table}_${snakeName(column)}_values`, sql`${column} <@ array[${sql.raw(literals(values))}]::text[]`);
}

function literals(values: readonly (string | number)[]) {
  return values.map((value) => (typeof value === "number" ? String(value) : `'${value.replaceAll("'", "''")}'`)).join(", ");
}

// `column.name` is still the TypeScript key here; a constraint is named for the Postgres column, as casing makes it.
function snakeName(column: { name: string }) {
  return column.name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}
