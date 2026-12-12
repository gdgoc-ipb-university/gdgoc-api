import { type AnyColumn, type SQL, sql } from "drizzle-orm";

/**
 * Convex's `withSearchIndex("search_name", (q) => q.search("fullName", term))` on a `searchIndex` column (the `simple`
 * configuration, no stemming): every word of `term` must begin a word of the name, ranked by `ts_rank_cd`. Order by
 * `rank` descending, then the table's `creationTime` and `id` descending, as Convex's relevance order broke ties newest
 * first. Null when `term` has no word, which finds nothing; otherwise the match and rank for a name column.
 */
export function nameSearch(term: string) {
  // The words, without the characters `to_tsquery` reads as operators.
  const words = term.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu);
  if (!words) return null;
  const query = sql`to_tsquery('simple', ${words.map((word) => `${word}:*`).join(" & ")})`;
  return (column: AnyColumn | SQL<string>) => {
    const text = sql`to_tsvector('simple', ${column})`;
    return { match: sql<boolean>`${text} @@ ${query}`, rank: sql<number>`ts_rank_cd(${text}, ${query})` };
  };
}
