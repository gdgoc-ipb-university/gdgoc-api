import { isDeepStrictEqual } from "node:util";
import type { Document } from "./archive";

type Rows = ReadonlyMap<string, Document>;
export type Operation = "insert" | "update" | "delete" | "conflict" | "keep" | "converged";
export type Change = { id: string; operation: Operation; sourceFields: string[]; targetFields: string[] };

function changed(before?: Document, after?: Document) {
  const fields = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  return [...fields].filter((field) => !isDeepStrictEqual(before?.[field], after?.[field])).sort();
}

/** A row changed differently on both sides always needs review, even for disjoint fields. */
export function* changes(base: Rows, source: Rows, target: Rows): Generator<Change> {
  const ids = new Set([...base.keys(), ...source.keys(), ...target.keys()]);
  for (const id of ids) {
    const before = base.get(id), incoming = source.get(id), current = target.get(id);
    const sourceMoved = !isDeepStrictEqual(before, incoming), targetMoved = !isDeepStrictEqual(before, current);
    if (!sourceMoved && !targetMoved) continue;
    const operation = !sourceMoved ? "keep"
      : targetMoved ? (isDeepStrictEqual(incoming, current) ? "converged" : "conflict")
      : !incoming ? "delete" : before ? "update" : "insert";
    yield { id, operation, sourceFields: changed(before, incoming), targetFields: changed(before, current) };
  }
}
