import { isDeepStrictEqual } from "node:util";
import { getTableColumns } from "drizzle-orm";
import { component, type Document, isCutover, type Snapshot } from "./archive";
import { changes } from "./changes";
import { convertRow, fileRef, type FileRef, tables } from "./mapping";

export type Row = Record<string, unknown>;
export type Edit = { id: string; before?: Row; after?: Row; file?: FileRef };
export type Edits = Map<string, Edit[]>;

/** Include missing optionals as null, both to compare against Postgres and to clear fields on update. */
export function mapped(name: string, row?: Document) {
  if (!row) return undefined;
  const values = convertRow(name, row);
  for (const field of Object.keys(getTableColumns(tables.get(name)!))) {
    if (!Object.hasOwn(values, field)) values[field] = null;
  }
  return normalize(name, values);
}

/** pgvector stores float32, while both exported JSON and Postgres's decimal text decode to JS doubles. */
export function normalize(name: string, values: Row) {
  if (name === "gogoFactVectors" && Array.isArray(values.embedding)) values.embedding = values.embedding.map(Math.fround);
  return values;
}

/** Keep only the changed rows in memory between tables. No file reads happen in the retryable transaction. */
export async function edits(base: Snapshot, source: Snapshot) {
  if (!isDeepStrictEqual(base.tables, source.tables)) throw new Error("Snapshot inventories differ");
  if (!base.tables.includes(component + "user") || !base.tables.includes("_storage")) throw new Error("Incomplete snapshots");
  const metadata = await source.rows("_storage");
  for (const row of (await base.rows("_storage")).values()) {
    // Storage IDs are immutable. Staff edits replace the reference instead of changing the file.
    if (metadata.has(row._id) && !isDeepStrictEqual(row, metadata.get(row._id))) throw new Error("Storage metadata changed in place");
  }
  const result: Edits = new Map();
  for (const name of base.tables) {
    if (name === "_tables" || name === component + "_tables" || name === component + "jwks" || name === "_storage" || isCutover(name)) continue;
    const [before, after] = await Promise.all([base.rows(name), source.rows(name)]);
    if (!tables.has(name) && (before.size || after.size)) throw new Error(`Unmapped table ${name}`);
    if (name === "memberStats") {
      // Only the known derived counters may be replaced by a rebuild.
      for (const rows of [before, after]) {
        if (rows.size > 1) throw new Error("Multiple member stats rows");
        for (const row of rows.values()) convertRow(name, row);
      }
      continue;
    }
    if (name === "memberProfiles" || name === "submissionFiles") {
      for (const row of after.values()) {
        const ref = fileRef(name, row);
        if (ref && !metadata.has(ref.id)) throw new Error("Missing _storage metadata");
      }
    }
    const batch: Edit[] = [];
    for (const { id } of changes(before, after, before)) {
      const original = before.get(id), incoming = after.get(id);
      const next = incoming && fileRef(name, incoming);
      const previous = original && fileRef(name, original);
      const file = next && previous?.key !== next.key ? next : undefined;
      const edit = { id, before: mapped(name, original), after: mapped(name, incoming), file };
      if (!isDeepStrictEqual(edit.before, edit.after)) batch.push(edit);
    }
    if (batch.length) result.set(name, batch);
  }
  return { incoming: result, metadata };
}
