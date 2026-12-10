import { SQL } from "bun";
import { migrate } from "drizzle-orm/bun-sql/migrator";
import { createDb, type Db } from "../src/db/client";
import { newId } from "../src/db/id";

export type TestDatabase = {
  db: Db;
  /** Closes the connections and drops the database; call it in `afterAll`. */
  drop(): Promise<void>;
};

/**
 * A database of its own for one test file, with every migration applied, so test files can run at once without seeing
 * each other's rows. DATABASE_URL must point at a Postgres 17 server whose user may create databases (README).
 */
export async function testDatabase(): Promise<TestDatabase> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL must point at a Postgres 17 server for the tests (README, Setup and run).");
  const name = `test_${newId()}`;
  const admin = new SQL({ url, max: 1 });
  await admin.unsafe(`create database "${name}"`);
  const target = new URL(url);
  target.pathname = `/${name}`;
  const db = createDb(target.toString(), { max: 4 });
  if (await Bun.file("drizzle/meta/_journal.json").exists()) await migrate(db, { migrationsFolder: "drizzle" });
  return {
    db,
    async drop() {
      await db.$client.close();
      await admin.unsafe(`drop database "${name}" with (force)`);
      await admin.close();
    },
  };
}
