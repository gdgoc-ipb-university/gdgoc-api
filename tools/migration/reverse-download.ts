import { link, mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isNotNull, sql } from "drizzle-orm";
import { maxFileBytes } from "../../packages/shared/src/lib/assignment";
import { photoLimits, photoTypes } from "../../packages/shared/src/lib/profile-photo";
import { bucketConfig, presign } from "../../packages/shared/src/lib/s3-sign";
import { createDb, type Db } from "../../src/db/client";
import { memberProfiles, submissionFiles } from "../../src/db/schema";
import { objectId } from "./reverse-storage";

async function save(temp: string, path: string, data: Buffer) {
  await writeFile(temp, data, { mode: 0o600 });
  try { await link(temp, path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || await realpath(path) !== path ||
        (await stat(path)).size !== data.length || !data.equals(await Bun.file(path).bytes())) throw new Error("Mirror mismatch");
  }
}

export async function download(db: Db, env: Record<string, string | undefined>) {
  if (!env.ROLLBACK_FILES) throw new Error("Missing ROLLBACK_FILES");
  const root = resolve(env.ROLLBACK_FILES);
  await mkdir(root, { mode: 0o700, recursive: true });
  if (await realpath(root) !== root || (await stat(root)).mode & 0o077) throw new Error("Expected a private directory");
  const { photos, files } = await db.transaction(async (tx) => {
    await tx.execute(sql`set transaction isolation level repeatable read, read only`);
    const photos = await tx.select({ owner: memberProfiles.ownerId, photoKey: memberProfiles.photoStorageId }).from(memberProfiles)
      .where(isNotNull(memberProfiles.photoStorageId));
    const files = await tx.select({ owner: submissionFiles.ownerId, key: submissionFiles.storageId,
      size: submissionFiles.size, type: submissionFiles.contentType }).from(submissionFiles);
    return { photos, files };
  });
  let copied = 0;
  for (const rows of [photos, files]) {
    for (const row of rows) {
      const photo = "photoKey" in row, key = photo ? row.photoKey! : row.key;
      if (!objectId(photo, row.owner, key).internalId) continue;
      const bucket = photo ? env.MEMBER_PHOTOS_BUCKET : env.ASSIGNMENT_SUBMISSIONS_BUCKET;
      const config = bucketConfig({ ...env, LEAGUE_SUBMISSIONS_BUCKET: bucket });
      if (!config || !/^[a-z0-9][a-z0-9.-]*$/.test(config.bucket)) throw new Error("Missing storage configuration");
      const endpoint = new URL(config.endpoint);
      if (endpoint.origin !== config.endpoint || !(endpoint.protocol === "https:" ||
          (endpoint.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)))) throw new Error("Unsafe endpoint");
      const url = await presign(config, { key, method: "GET", now: Date.now(), expiresIn: 60 });
      const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(60_000), decompress: false });
      const size = Number(response.headers.get("content-length")), contentType = response.headers.get("content-type");
      if (response.status !== 200 || !response.body || !Number.isSafeInteger(size) || size <= 0 || !contentType ||
          (photo ? size > photoLimits.maxBytes || !photoTypes.some((t) => t === contentType)
            : size > maxFileBytes || size !== row.size || contentType !== row.type)) {
        await response.body?.cancel();
        throw new Error("Unexpected object metadata");
      }
      const bytes = Buffer.allocUnsafe(size);
      let offset = 0;
      const reader = response.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (offset + value.byteLength > size) {
          await reader.cancel();
          throw new Error("Oversized object");
        }
        bytes.set(value, offset);
        offset += value.byteLength;
      }
      if (offset !== size) throw new Error("Truncated object");
      const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("base64");
      const path = join(root, key);
      for (const dir of [dirname(dirname(path)), dirname(path)]) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        if (await realpath(dir) !== dir) throw new Error("Unsafe mirror directory");
      }
      const temp = await mkdtemp(join(root, ".object-"));
      try {
        await save(join(temp, "bytes"), path, bytes);
        await save(join(temp, "metadata"), path + ".json", Buffer.from(JSON.stringify({ size, contentType, sha256 })));
      } finally { await rm(temp, { recursive: true, force: true }); }
      copied++;
    }
  }
  return copied;
}

if (import.meta.main) {
  let db: Db | undefined;
  try {
    if (process.argv.length !== 2 || !process.env.MIGRATION_DATABASE_URL) throw new Error();
    db = createDb(process.env.MIGRATION_DATABASE_URL, { max: 1 });
    console.log("Rollback uploads copied or verified", await download(db, process.env));
  } catch {
    console.error("Rollback download stopped. Check database, private mirror and storage configuration.");
    process.exitCode = 1;
  } finally { await db?.$client.close(); }
}
