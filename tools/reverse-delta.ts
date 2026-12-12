import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sql } from "drizzle-orm";
import { createDb, type Db } from "../src/db/client";
import { nativeTable } from "../src/db/native-id";
import { component, type Document } from "./migration/archive";
import { convertRow, tables } from "./migration/mapping";
import { publish, stage } from "./migration/reverse-archive";
import { Auth, Counts } from "./migration/reverse-guards";
import { inventory } from "./migration/reverse-manifest";
import { document, reconcile, validate } from "./migration/reverse-rows";
import { Files } from "./migration/reverse-storage";

export async function reverse(db: Db, basePath: string, targetPath: string, output: string, mirror?: string) {
  const base = await inventory(basePath), target = await inventory(targetPath);
  if (base.encoded !== target.encoded || !isDeepStrictEqual(base.snapshot.tables, target.snapshot.tables) ||
      (process.env.CONVEX_TABLE_NUMBERS !== undefined && process.env.CONVEX_TABLE_NUMBERS !== base.encoded)) {
    throw new Error("Rollback inventories differ");
  }
  const files = new Files(await base.snapshot.rows("_storage"), await target.snapshot.rows("_storage"));
  // Untouched component data (including signing keys) comes exclusively from the frozen target.
  for (const name of target.snapshot.tables) {
    if (tables.has(name) || name === "_tables" || name === component + "_tables" || name === "_storage") continue;
    for (const row of (await target.snapshot.rows(name)).values()) {
      if (name === component + "_storage") nativeTable(row._id);
      else validate(name, row, target.numbers);
    }
  }
  const temp = await mkdtemp(join(dirname(resolve(output)), ".reverse-"));
  const directory = join(temp, "rows");
  try {
    const auth = new Auth(), counts = new Counts();
    const complete = await db.transaction(async (tx) => {
      await tx.execute(sql`set transaction isolation level repeatable read, read only`);
      const stats = await tx.select().from(tables.get("memberStats")!).limit(2);
      if (stats.length !== 1) throw new Error("Expected seeded database");
      for (const [name, table] of tables) {
        if (name === "memberStats") continue;
        const [before, current] = await Promise.all([base.snapshot.rows(name), target.snapshot.rows(name)]);
        for (const row of before.values()) validate(name, row, base.numbers);
        const incoming = new Map<string, Document>();
        for (const values of await tx.select().from(table)) {
          const row = document(name, values, before.get(values.id as string), files);
          validate(name, row, base.numbers);
          incoming.set(row._id, row);
        }
        const result = reconcile(before, incoming, current);
        console.log(name, JSON.stringify(result));
        if (result.conflict) return false;
        for (const row of current.values()) {
          validate(name, row, target.numbers);
          convertRow(name, row);
          auth.retain(name, row);
          files.retain(name, row);
          if (name === "memberProfiles") counts.count(row);
        }
        await stage(directory, name, current.values());
      }
      auth.verify();
      const statsRow = counts.rebuild(await target.snapshot.rows("memberStats"), document("memberStats", stats[0], undefined, files));
      validate("memberStats", statsRow, target.numbers);
      await stage(directory, "memberStats", [statsRow]);
      return true;
    });
    if (!complete) return false;
    await files.stage(directory, mirror);
    await stage(directory, "_storage", files.target.values());
    await publish(temp, targetPath, output);
    return true;
  } finally { await rm(temp, { recursive: true, force: true }); }
}

if (import.meta.main) {
  let db: Db | undefined;
  try {
    const [base, target, output, ...extra] = process.argv.slice(2);
    const url = process.env.MIGRATION_DATABASE_URL;
    if (!base || !target || !output || extra.length || !url) throw new Error();
    db = createDb(url, { max: 1 });
    const ok = await reverse(db, base, target, output, process.env.ROLLBACK_FILES);
    if (ok) console.log("Rollback archive ready. No import performed.");
    else { console.error("Rollback conflict. No archive published."); process.exitCode = 2; }
  } catch {
    console.error("Rollback stopped. Check snapshots, native IDs, MIGRATION_DATABASE_URL, file mirror and new output path.");
    process.exitCode = 1;
  } finally { await db?.$client.close(); }
}
