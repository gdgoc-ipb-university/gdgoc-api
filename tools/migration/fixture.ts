import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { component, Snapshot } from "./archive";

export const doc = (_id: string, fields: object = {}) => ({ _id, _creationTime: 1.25, ...fields });
export const file = (id: string, text: string) => doc(id, {
  size: Buffer.byteLength(text), sha256: new Bun.CryptoHasher("sha256").update(text).digest("base64"), contentType: "image/png",
});

/** Synthetic native ZIPs generated outside the checkout. */
export async function fixtures() {
  const root = await mkdtemp(join(tmpdir(), "convex-export-"));
  let index = 0;
  async function archive(tables: Record<string, object[]>, files: Record<string, string> = {}) {
    const directory = join(root, String(++index));
    const all = { _storage: [], ...tables } as Record<string, object[]>;
    for (const prefix of ["", component]) {
      const names = Object.keys(tables).filter((name) => name.includes("/") === Boolean(prefix) && !name.startsWith("_storage"));
      all[prefix + "_tables"] = names.map((name, id) => ({ name: name.slice(prefix.length), id: id + 1 }));
    }
    for (const [table, rows] of Object.entries(all)) {
      await Bun.write(join(directory, table, "documents.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n"));
    }
    for (const [name, text] of Object.entries(files)) await Bun.write(join(directory, name), text);
    const zip = directory + ".zip";
    const result = Bun.spawnSync(["zip", "-qr", zip, "."], { cwd: directory });
    if (result.exitCode) throw new Error("Cannot build fixture ZIP");
    return Snapshot.open(zip);
  }
  return { archive, root, drop: () => rm(root, { recursive: true, force: true }) };
}
