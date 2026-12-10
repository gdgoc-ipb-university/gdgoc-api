import { SQL } from "bun";
import type { ExtractTablesWithRelations } from "drizzle-orm";
import { type BunSQLDatabase, drizzle } from "drizzle-orm/bun-sql";
import type { BunSQLTransaction } from "drizzle-orm/bun-sql/session";
import * as schema from "./schema";

type Schema = typeof schema;

/** A database handle: Drizzle on Bun's Postgres client, with the whole schema for relational queries. */
export type Db = BunSQLDatabase<Schema> & { $client: SQL };
/** The handle inside a transaction, as `write()` passes it. */
export type Tx = BunSQLTransaction<Schema, ExtractTablesWithRelations<Schema>>;

export function createDb(url: string, options: { max?: number } = {}): Db {
  const client = new SQL({ url, max: options.max ?? 10 });
  // snake_case in Postgres, camelCase in TypeScript, as drizzle.config.ts generates migrations.
  return drizzle({ client, schema, casing: "snake_case" });
}
