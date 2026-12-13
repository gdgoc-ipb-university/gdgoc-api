import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { component, isCutover, Snapshot } from "./migration/archive";
import { changes, type Operation } from "./migration/changes";

/** Given a common baseline, what would have to move from source to target? No writes to either side. */
export async function plan(base: Snapshot, source: Snapshot, target: Snapshot, output: string, log: (line: string) => void = console.log) {
  for (const other of [source, target]) {
    if (JSON.stringify(base.tables) !== JSON.stringify(other.tables)) throw new Error("Table inventories differ");
  }
  if (!base.tables.includes("_storage") || !base.tables.includes(component + "user")) {
    throw new Error("Include file storage and Better Auth in all three snapshots");
  }
  let conflicts = 0;
  async function* records() {
    for (const table of base.tables) {
      if (table === "_tables" || table === component + "_tables" || isCutover(table)) continue;
      const [original, incoming, current] = await Promise.all([base.rows(table), source.rows(table), target.rows(table)]);
      const counts: Record<Operation, number> = { insert: 0, update: 0, delete: 0, conflict: 0, keep: 0, converged: 0 };
      for (const change of changes(original, incoming, current)) {
        counts[change.operation]++;
        if (table === "_storage" && ["insert", "update"].includes(change.operation)) await source.blob(incoming.get(change.id)!);
        yield JSON.stringify({ table, ...change }) + "\n";
      }
      conflicts += counts.conflict;
      log(table + " " + JSON.stringify(counts));
    }
    yield JSON.stringify({ complete: true, conflicts }) + "\n";
  }
  await pipeline(records(), createWriteStream(output, { flags: "wx", mode: 0o600 }));
  return conflicts;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length !== 4) throw new Error("Usage: bun tools/delta.ts BASE.zip SOURCE.zip TARGET.zip NEW_PLAN.jsonl");
  try {
    const [base, source, target] = await Promise.all(args.slice(0, 3).map((path) => Snapshot.open(path)));
    const conflicts = await plan(base, source, target, args[3]);
    if (conflicts) { console.error(`${conflicts} conflicts need review`); process.exitCode = 2; }
  } catch {
    console.error("Delta stopped. Check the ZIPs, unzip installation and output path. Discard any incomplete plan.");
    process.exitCode = 1;
  }
}
