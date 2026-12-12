import { isDeepStrictEqual } from "node:util";
import { nativeTable } from "../../src/db/native-id";
import { component, type Document } from "./archive";
import { changes } from "./changes";
import { convertRow } from "./mapping";
import { normalize, type Row } from "./pg-changes";
import type { Files } from "./reverse-storage";

// Start with the actual native row. SQL cannot distinguish absent from null or recover
// auth creation times, ignored component fields, or the original doubles behind a vector.
export function document(name: string, values: Row, before: Document | undefined, files: Files) {
  const old = before && normalize(name, convertRow(name, before));
  const auth = name.startsWith(component);
  const created = auth ? before?._creationTime ?? values.createdAt ?? values.lastRequest : values.creationTime;
  const time = created instanceof Date ? created.getTime() : created;
  if (typeof time !== "number" || !Number.isFinite(time) || typeof values.id !== "string") throw new Error("Invalid system fields");
  const row: Document = { ...before, _id: values.id, _creationTime: time };
  for (const [field, value] of Object.entries(normalize(name, values))) {
    if (field === "id" || field === "creationTime") continue;
    if (field === "photoStorageId" || field === "storageId") {
      if (value === null) delete row[field];
      else row[field] = files.reference(name, values, value);
    } else if (value === null) {
      if (name === "flagTaskStats" && field === "firstBlood") row[field] = null;
      else if (old?.[field] !== null) delete row[field];
    } else if (!isDeepStrictEqual(old?.[field], value)) {
      // pg-boss jobs do not exist in Convex. Drain or reconcile before rollback.
      if (field === "jobId" || field === "roleJobId") throw new Error("Unresolved worker job");
      row[field] = value instanceof Date ? value.getTime() : value;
    }
  }
  convertRow(name, row);
  return row;
}

export function reconcile(base: Map<string, Document>, source: Map<string, Document>, target: Map<string, Document>) {
  const counts = { insert: 0, update: 0, delete: 0, conflict: 0, keep: 0, converged: 0 };
  for (const { id, operation } of changes(base, source, target)) {
    counts[operation]++;
    if (operation === "delete") target.delete(id);
    if (operation === "insert" || operation === "update") target.set(id, source.get(id)!);
  }
  return counts;
}

// Convex v.id checks the table number, not existence: historical links can outlive their documents.
const links = new Map(Object.entries({
  appreciationId: "appreciations", cohortId: "cohorts", assignmentId: "assignments", submissionId: "assignmentSubmissions",
  gatheringId: "gatherings", paymentId: "leaguePayments", factId: "gogoFacts", roleId: "roles", enrolmentId: "enrolments",
}));

export function validate(name: string, row: Document, numbers: Map<string, number>) {
  function check(id: unknown, table: string) {
    if (nativeTable(id) !== numbers.get(table)) throw new Error("Wrong native table");
  }
  check(row._id, name);
  if (name.startsWith(component)) return;
  for (const [key, table] of links) if (Object.hasOwn(row, key)) check(row[key], table);
  if (row.teamId !== undefined) check(row.teamId, name === "enrolments" ? "teams" : "leagueTeams");
  if (name === "accessLog" && row.viewAs) check((row.viewAs as Row).id, "viewAs");
  if (name === "leagueSubmissions" || name === "leagueSubmissionVersions") {
    for (const file of row.files as Row[]) check(file.uploadId, "leagueUploads");
  }
}
