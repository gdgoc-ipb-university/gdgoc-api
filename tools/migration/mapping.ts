import { getTableColumns, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import * as schema from "../../src/db/schema";
import { component, type Document } from "./archive";

// The exports in src/db/schema have the same names as the Convex tables. Only system fields,
// Better Auth dates, and Convex storage references change representation.
export const tables = new Map<string, PgTable>();
for (const [name, table] of Object.entries(schema)) {
  if (is(table, PgTable) && table !== schema.workerSwitches && "creationTime" in table) tables.set(name, table);
}
for (const [model, table] of Object.entries(schema.authSchema)) tables.set(component + model, table);

const unusedUserFields = new Set(["twoFactorEnabled", "isAnonymous", "username", "displayUsername", "phoneNumber", "phoneNumberVerified", "userId"]);
export type FileRef = { key: string; id: string; contentType?: unknown; bucket: "MEMBER_PHOTOS_BUCKET" | "ASSIGNMENT_SUBMISSIONS_BUCKET" };

export function fileRef(name: string, row: Document): FileRef | null {
  const photo = name === "memberProfiles";
  if (!photo && name !== "submissionFiles") return null;
  const id = photo ? row.photoStorageId : row.storageId;
  if (photo && id === undefined) return null;
  for (const part of [row.ownerId, id]) {
    if (typeof part !== "string" || !/^[a-zA-Z0-9_-]+$/.test(part)) throw new Error(`Invalid file reference in ${name}`);
  }
  return { key: `${photo ? "photos" : "submissions"}/${row.ownerId}/${id}`, id: String(id), contentType: row.contentType,
    bucket: photo ? "MEMBER_PHOTOS_BUCKET" : "ASSIGNMENT_SUBMISSIONS_BUCKET" };
}

export function convertRow(name: string, row: Document) {
  const table = tables.get(name);
  if (!table) throw new Error("Unknown export table");
  const columns = getTableColumns(table);
  const auth = name.startsWith(component);
  const out: Record<string, unknown> = { id: row._id };
  if (!auth) out.creationTime = row._creationTime;
  for (const [field, value] of Object.entries(row)) {
    if (field === "_id" || field === "_creationTime") continue;
    if (name === component + "user" && unusedUserFields.has(field) && (value === null || value === false)) continue;
    if (!Object.hasOwn(columns, field) || field === "id" || field === "creationTime") throw new Error(`Unmapped field in ${name}`);
    const column = columns[field];
    if (value === null) {
      if (column.notNull) throw new Error(`Unexpected null in ${name}.${field}`);
      out[field] = null;
    } else if (column.columnType === "PgTimestamp") {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || !Number.isFinite(new Date(value).getTime())) {
        throw new Error(`Invalid timestamp in ${name}.${field}`);
      }
      out[field] = new Date(value);
    } else {
      // League uses custom JSONB columns to avoid double encoding objects and arrays in Bun.
      const valid = column.dataType === "array" ? Array.isArray(value)
        : column.getSQLType() === "jsonb" ? typeof value === "object"
        : typeof value === column.dataType;
      if (!valid) throw new Error(`Wrong type in ${name}.${field}`);
      out[field] = value;
    }
  }
  for (const [field, column] of Object.entries(columns)) {
    if (column.notNull && !Object.hasOwn(out, field)) throw new Error(`Missing field in ${name}.${field}`);
  }
  const file = fileRef(name, row);
  if (file) out[name === "memberProfiles" ? "photoStorageId" : "storageId"] = file.key;
  return out;
}
