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
export async function testDatabase(template: string | null | undefined = process.env.TEST_DB_TEMPLATE): Promise<TestDatabase & { name: string }> {
  if (template && !/^test_[a-z0-9]{32}$/.test(template)) throw new Error("Invalid test database template");
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL must point at a Postgres 17 server for the tests (README, Setup and run).");
  const name = `test_${newId()}`;
  const admin = new SQL({ url, max: 1 });
  const source = template ? ` template "${template}"` : "";
  await admin.unsafe(`create database "${name}"${source}`);
  const target = new URL(url);
  target.pathname = `/${name}`;
  const db = createDb(target.toString(), { max: 4 });
  const database = {
    name, db,
    async drop() {
      await db.$client.close();
      await admin.unsafe(`drop database "${name}" with (force)`);
      await admin.close();
    },
  };
  try {
    if (!template && await Bun.file("drizzle/meta/_journal.json").exists()) await migrate(db, { migrationsFolder: "drizzle" });
    return database;
  } catch (error) {
    await database.drop();
    throw error;
  }
}
