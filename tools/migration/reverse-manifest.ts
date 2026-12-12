import { resolve } from "node:path";
import { component, Snapshot } from "./archive";
import { tables } from "./mapping";

/** Snapshot checks the inventory. Native IDs also depend on the numbers, local to each namespace. */
export async function inventory(path: string) {
  const snapshot = await Snapshot.open(path);
  const numbers = new Map<string, number>();
  for (const prefix of ["", component]) {
    const entry = prefix + "_tables/documents.jsonl";
    const result = Bun.spawnSync(["unzip", "-p", resolve(path), entry], { stderr: "ignore" });
    if (!result.success) throw new Error("Cannot read native manifest");
    const used = new Set<number>();
    for (const line of result.stdout.toString().trimEnd().split("\n")) {
      const { name, id } = JSON.parse(line);
      if (!Number.isInteger(id) || id < 1 || id > 0xffffffff || used.has(id) || name.startsWith("_")) {
        throw new Error("Invalid native table number or name");
      }
      used.add(id);
      numbers.set(prefix + name, id);
    }
  }
  for (const name of [...tables.keys(), component + "jwks"]) {
    if (!numbers.has(name)) throw new Error("Missing rollback table");
  }
  if (!snapshot.tables.includes("_storage")) throw new Error("Missing file storage");
  const sorted = [...numbers].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const encoded = Buffer.from(JSON.stringify(sorted)).toString("base64url");
  return { snapshot, numbers, encoded };
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 3) throw new Error();
    console.log((await inventory(process.argv[2])).encoded);
  } catch {
    console.error("Expected a complete native snapshot: bun tools/migration/reverse-manifest.ts BASE.zip");
    process.exitCode = 1;
  }
}
