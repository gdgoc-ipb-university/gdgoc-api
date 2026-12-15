import { join } from "node:path";
import { sql } from "drizzle-orm";
import type { Db } from "../../src/db/client";
import { nativeId } from "../../src/db/native-id";
import { component } from "./archive";
import { tables } from "./mapping";
import { inventory } from "./reverse-manifest";

export const userTable = component + "user", keysTable = component + "jwks";
const names = [...tables.keys(), keysTable, "cutoverControl", "cutoverWork"];
export const numbers = new Map(names.map((name, index) => [name, 10001 + index]));
export const id = (name: string, seed = 1) => nativeId(numbers.get(name)!, new Uint8Array(16).fill(seed));
export const owner = id(userTable);
export const photo = nativeId(540, new Uint8Array(16).fill(2));
export const stamp = 1_700_000_000_000;
export const user = { _id: owner, _creationTime: stamp + 0.5, name: "private-name", email: "test@example.invalid",
  emailVerified: true, createdAt: stamp, updatedAt: stamp, image: null, isAnonymous: false };
export const profile = { _id: id("memberProfiles"), _creationTime: stamp + 0.75, ownerId: owner, fullName: "private-name",
  campus: "IPB", studyProgram: "Test", nextStep: 6, revision: 1, updatedAt: stamp, completedAt: stamp, photoStorageId: photo };
export const sha = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("base64");

export async function archive(root: string, label: string, changes: Record<string, object[]> = {}, bytes = "photo") {
  const dir = join(root, label);
  const docs: Record<string, object[]> = {
    ...Object.fromEntries(names.map((name) => [name, []])),
    [userTable]: [user], [keysTable]: [{ _id: id(keysTable), _creationTime: stamp, publicKey: "test", privateKey: "fixture-key", createdAt: stamp }],
    memberProfiles: [profile], memberStats: [{ _id: id("memberStats"), _creationTime: stamp, counts: [{ key: "members", count: 1 }], rebuiltAt: stamp }],
    cardCounters: [{ _id: id("cardCounters"), _creationTime: stamp, period: "test", issued: 2 }],
    _storage: [{ _id: photo, _creationTime: stamp, size: 5, contentType: "image/png", sha256: sha("photo"), internalId: "ff354567-8cb9-4f89-85d9-fd9bdd7a71f6" }],
    [component + "_storage"]: [], ...changes,
  };
  for (const prefix of ["", component]) {
    docs[prefix + "_tables"] = names.filter((name) => name.includes("/") === !!prefix)
      .map((name) => ({ name: name.slice(prefix.length), id: numbers.get(name) }));
  }
  for (const [name, rows] of Object.entries(docs)) {
    await Bun.write(join(dir, name, "documents.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n"));
  }
  await Bun.write(join(dir, "_storage", photo + ".png"), bytes);
  const result = Bun.spawnSync(["python3", "-I", "-c", "import sys,shutil;shutil.make_archive(sys.argv[1],'zip',sys.argv[1])", dir]);
  if (!result.success) throw new Error("Cannot create fixture");
  return dir + ".zip";
}

export async function run(db: Db, base: string, target: string, out: string, mirror?: string) {
  const url = new URL(process.env.DATABASE_URL!);
  const [row] = await db.execute(sql`select current_database() as name`);
  url.pathname = "/" + row.name;
  const { encoded } = await inventory(base);
  const child = Bun.spawn(["bun", "tools/reverse-delta.ts", base, target, out], {
    env: { PATH: process.env.PATH, MIGRATION_DATABASE_URL: url.toString(), CONVEX_TABLE_NUMBERS: encoded, ROLLBACK_FILES: mirror },
    stdout: "pipe", stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (/fixture-key|private-name|test@example|postgres:|postgresql:/.test(stdout + stderr)) throw new Error("Sensitive CLI output");
  return code;
}
