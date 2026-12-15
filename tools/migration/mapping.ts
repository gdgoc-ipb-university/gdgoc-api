import { getTableColumns, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { divisions } from "../../packages/shared/src/lib/onboarding";
import * as schema from "../../src/db/schema";
import { component, type Document } from "./archive";

// The exports in src/db/schema have the same names as the Convex tables. Only system fields,
// Better Auth dates, and Convex storage references change representation.
export const tables = new Map<string, PgTable>();
for (const [name, table] of Object.entries(schema)) {
  if (is(table, PgTable) && table !== schema.workerSwitches && "creationTime" in table) tables.set(name, table);
}
for (const [model, table] of Object.entries(schema.authSchema)) tables.set(component + model, table);

const unusedFlags = ["twoFactorEnabled", "isAnonymous", "phoneNumberVerified"];
const unusedUserFields = [...unusedFlags, "username", "displayUsername", "phoneNumber", "userId"];

// Rebuilding counts reports drift by key. Accept only public counters, never arbitrary exported text.
const counters = new Set([
  "members", "core", "bod", "league", "deactivated", "unconfirmed",
  ...divisions.map((name) => `division:${name}`), ...schema.memberTypes.map((name) => `audience:${name}`),
]);

function validateCounts(value: unknown) {
  if (!Array.isArray(value)) throw new Error("Invalid member counts");
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || !counters.has(item.key) || seen.has(item.key) || !Number.isSafeInteger(item.count) ||
      Object.keys(item).length !== 2) throw new Error("Invalid member counter");
    seen.add(item.key);
  }
}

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
    if (name === component + "user" && ((value === null && unusedUserFields.includes(field)) || (value === false && unusedFlags.includes(field)))) continue;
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
      // Custom JSONB columns avoid double encoding objects and arrays in Bun.
      const valid = column.columnType === "PgArray" ? Array.isArray(value) && value.every((entry) => typeof entry === "string")
        : column.columnType === "PgVector" ? Array.isArray(value) && value.every(Number.isFinite)
        : column.getSQLType() === "jsonb" ? typeof value === "object"
        : typeof value === column.dataType;
      if (!valid) throw new Error(`Wrong type in ${name}.${field}`);
      out[field] = value;
    }
  }
  for (const [field, column] of Object.entries(columns)) {
    if (column.notNull && !Object.hasOwn(out, field)) throw new Error(`Missing field in ${name}.${field}`);
  }
  if (name === "memberStats") validateCounts(row.counts);
  if (name === "memberProfiles" && row.division && !counters.has(`division:${row.division}`)) throw new Error("Unknown member division");
  const file = fileRef(name, row);
  if (file) out[name === "memberProfiles" ? "photoStorageId" : "storageId"] = file.key;
  return out;
}
