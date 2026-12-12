import { isDeepStrictEqual } from "node:util";
import { getTableColumns } from "drizzle-orm";
import { component, type Document, type Snapshot } from "./archive";
import { changes } from "./changes";
import { convertRow, fileRef, type FileRef, tables } from "./mapping";

export type Row = Record<string, unknown>;
export type Edit = { id: string; before?: Row; after?: Row; file?: FileRef };
export type Edits = Map<string, Edit[]>;

/** Include missing optionals as null, both to compare against Postgres and to clear fields on update. */
function mapped(name: string, row?: Document) {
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
  const result: Edits = new Map();
  for (const name of base.tables) {
    if (name === "_tables" || name === component + "_tables" || name === component + "jwks") continue;
    const [before, after] = await Promise.all([base.rows(name), source.rows(name)]);
    if (name === "_storage") {
      // Storage IDs are immutable. Staff edits replace the reference instead of changing the file.
      for (const [id, row] of before) {
        if (after.has(id) && !isDeepStrictEqual(row, after.get(id))) throw new Error("Storage metadata changed in place");
      }
      continue;
    }
    if (!tables.has(name) && (before.size || after.size)) throw new Error(`Unmapped table ${name}`);
    if (name === "memberStats") continue; // Derived from the reconciled profiles before commit.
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
  return result;
}
