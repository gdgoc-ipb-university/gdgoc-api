import { sql } from "drizzle-orm";
import { createDb, type Db, type Tx } from "../src/db/client";
import { rebuildCounts } from "../src/modules/members/counts";
import { component, isCutover, Snapshot } from "./migration/archive";
import { convertRow, tables } from "./migration/mapping";
import { type SaveFile, storage, uploader } from "./migration/storage";

const dryRun = new Error("Dry run complete");

async function empty(db: Tx) {
  for (const [name, table] of tables) {
    const [row] = await db.select({ found: sql`1` }).from(table).limit(1);
    if (row) throw new Error(`Expected an empty destination for ${name}`);
  }
}

async function load(db: Tx, snapshot: Snapshot, name: string) {
  const table = tables.get(name);
  let count = 0;
  const batch = [];
  for await (const row of snapshot.documents(name)) {
    count++;
    if (name === component + "jwks") continue; // Convex-only keys, deliberately retired with its JWTs.
    if (!table) throw new Error(`No mapping for nonempty table ${name}`);
    if (name === "memberStats" && count > 1) throw new Error("Multiple member stats rows");
    batch.push(convertRow(name, row));
    if (batch.length === 250) {
      await db.insert(table).values(batch);
      batch.length = 0;
    }
  }
  if (table && batch.length) await db.insert(table).values(batch);
  return count;
}

/** A dry run exercises the actual constraints, including Better Auth uniqueness, and rolls back. */
export async function convert(db: Db, snapshot: Snapshot, options: { save?: SaveFile; log?: (line: string) => void } = {}) {
  const log = options.log ?? console.log;
  if (!snapshot.tables.includes(component + "user") || !snapshot.tables.includes("_storage")) {
    throw new Error("Include Better Auth and file storage in the export");
  }
  await db.transaction(empty);
  const files = await storage(snapshot, options.save);
  log(`${files} file references ${options.save ? "copied or verified" : "verified"}`);
  let rows = 0, members = 0;
  try {
    await db.transaction(async (tx) => {
      // Block writers during import, even if a second run passed the initial empty check at the same time.
      await tx.execute(sql`lock table ${sql.join([...tables.values()], sql`, `)} in share row exclusive mode nowait`);
      await empty(tx);
      for (const name of snapshot.tables) {
        if (name === "_tables" || name === component + "_tables" || name === "_storage" || isCutover(name)) continue;
        log(`Reading ${name}`);
        const count = await load(tx, snapshot, name);
        if (tables.has(name)) rows += count;
        log(`${name} ${count} ${tables.has(name) ? "staged" : "skipped"}`);
      }
      members = (await rebuildCounts(tx)).members;
      if (!options.save) throw dryRun;
    });
  } catch (error) {
    if (error !== dryRun) throw error;
  }
  log(`${options.save ? "Committed" : "Rolled back"} ${rows} rows, ${members} onboarded members`);
  return { rows, files, members };
}

if (import.meta.main) {
  const [file, mode, ...rest] = process.argv.slice(2);
  if (!file || (mode !== undefined && mode !== "--apply") || rest.length) throw new Error("Usage: bun tools/convert.ts EXPORT.zip [--apply]");
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url) throw new Error("MIGRATION_DATABASE_URL must point to a migrated, empty database");
  let db: Db | undefined;
  try {
    db = createDb(url);
    await convert(db, await Snapshot.open(file), { save: mode ? uploader(process.env) : undefined });
  } catch {
    console.error("Conversion stopped. Check the export, empty database, migrations and storage configuration. Previously copied files remain.");
    process.exitCode = 1;
  } finally { await db?.$client.close(); }
}
