import { isDeepStrictEqual } from "node:util";
import { eq, getTableColumns, inArray } from "drizzle-orm";
import { createDb, type Db, type Tx } from "../src/db/client";
import { memberStats } from "../src/db/schema/members";
import { write } from "../src/db/write";
import { rebuildCounts } from "../src/modules/members/counts";
import { Snapshot } from "./migration/archive";
import { tables } from "./migration/mapping";
import { edits, normalize, type Edits } from "./migration/pg-changes";
import { copyFile, type SaveFile, uploader } from "./migration/storage";

/** Check only source-side changes. Current rows matching the new value already converged, including deletions. */
async function reconcile(tx: Tx, incoming: Edits) {
  // Conversion always rebuilds the stats row, even for an empty source. Catch an unseeded database.
  const [stats] = await tx.select({ id: memberStats.id }).from(memberStats).limit(1);
  if (!stats) throw new Error("Missing initial import");
  const pending: Edits = new Map(), conflicts: { table: string; id: string }[] = [];
  for (const [name, rows] of incoming) {
    const table = tables.get(name)!, { id } = getTableColumns(table);
    for (let start = 0; start < rows.length; start += 500) {
      const batch = rows.slice(start, start + 500);
      const stored = await tx.select().from(table).where(inArray(id, batch.map((row) => row.id)));
      const current = new Map(stored.map((row) => [row.id, normalize(name, row)]));
      for (const row of batch) {
        const found = current.get(row.id);
        if (isDeepStrictEqual(found, row.after)) continue;
        if (!isDeepStrictEqual(found, row.before)) conflicts.push({ table: name, id: row.id });
        else {
          if (!pending.has(name)) pending.set(name, []);
          pending.get(name)!.push(row);
        }
      }
    }
  }
  return { conflicts, pending };
}

async function apply(tx: Tx, pending: Edits) {
  for (const [name, rows] of pending) {
    const table = tables.get(name)!, { id } = getTableColumns(table);
    // Release unique keys held by deleted rows first. Any remaining constraint failure rolls back the batch.
    for (const row of rows) if (!row.after) await tx.delete(table).where(eq(id, row.id));
    for (const row of rows) if (row.before && row.after) await tx.update(table).set(row.after).where(eq(id, row.id));
    for (const row of rows) if (!row.before && row.after) await tx.insert(table).values(row.after);
  }
  if (pending.has("memberProfiles")) await rebuildCounts(tx);
}

export async function delta(db: Db, base: Snapshot, source: Snapshot, save?: SaveFile) {
  const { incoming, metadata } = await edits(base, source);
  const preview = await write(db, (tx) => reconcile(tx, incoming));
  if (preview.conflicts.length) return preview;
  for (const batch of incoming.values()) {
    for (const { file } of batch) {
      if (file) await copyFile(source, metadata, file, save);
    }
  }
  if (!save) return preview;
  return write(db, async (tx) => {
    const checked = await reconcile(tx, incoming);
    if (!checked.conflicts.length) await apply(tx, checked.pending);
    return checked;
  });
}

if (import.meta.main) {
  const [base, source, mode, ...rest] = process.argv.slice(2);
  if (!base || !source || (mode !== undefined && mode !== "--apply") || rest.length) {
    throw new Error("Usage: bun tools/apply-delta.ts BASE.zip SOURCE.zip [--apply]");
  }
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url) throw new Error("Set MIGRATION_DATABASE_URL to the database seeded from BASE.zip");
  let db: Db | undefined;
  try {
    db = createDb(url);
    const result = await delta(db, await Snapshot.open(base), await Snapshot.open(source), mode ? uploader(process.env) : undefined);
    for (const [name, rows] of result.pending) console.log(name, rows.length);
    const conflicts = new Set<string>();
    for (const { table } of result.conflicts) conflicts.add(table);
    for (const table of conflicts) console.error("Conflict", table);
    if (result.conflicts.length) { console.error("No database changes applied"); process.exitCode = 2; }
    else console.log(mode ? "Committed" : "Preview only");
  } catch {
    console.error("Delta stopped. Check the exports, database, constraints and file configuration. Copied objects remain.");
    process.exitCode = 1;
  } finally { await db?.$client.close(); }
}
