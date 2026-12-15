/**
 * Convex's `.unique()`: the one row, null for none, and an error for more than one, which means an invariant broke.
 * Select with `.limit(2)` so a duplicate is seen without reading the rest.
 */
export function unique<Row>(rows: Row[], what: string): Row | null {
  if (rows.length > 1) throw new Error(`Expected at most one ${what}, found more`);
  return rows[0] ?? null;
}
