import { bucketConfig, presign } from "../../packages/shared/src/lib/s3-sign";
import type { Document, Snapshot } from "./archive";
import { fileRef, type FileRef } from "./mapping";

export type SaveFile = (ref: FileRef, bytes: ArrayBuffer, type: string) => Promise<void>;

export async function copyFile(snapshot: Snapshot, metadata: Map<string, Document>, ref: FileRef, save?: SaveFile) {
  const file = metadata.get(ref.id);
  if (!file) throw new Error("Missing _storage metadata");
  const type = file.contentType ?? ref.contentType ?? "application/octet-stream";
  if (typeof type !== "string" || !type || /[\r\n]/.test(type)) throw new Error("Invalid content type");
  const bytes = await snapshot.blob(file);
  if (save) await save(ref, bytes, type);
}

/** Check every referenced object, even on dry runs. Unattached uploads stay in the original archive. */
export async function storage(snapshot: Snapshot, save?: SaveFile) {
  const metadata = await snapshot.rows("_storage");
  let files = 0;
  for (const name of ["memberProfiles", "submissionFiles"]) {
    if (!snapshot.tables.includes(name)) continue;
    for await (const row of snapshot.documents(name)) {
      const ref = fileRef(name, row);
      if (!ref) continue;
      await copyFile(snapshot, metadata, ref, save);
      files++;
    }
  }
  return files;
}

/** Conditional PUT keeps existing objects intact. A retry must verify the object already there. */
export function uploader(env: Record<string, string | undefined>, send: (req: Request) => Promise<Response> = fetch): SaveFile {
  return async ({ bucket, key }, bytes, type) => {
    const config = bucketConfig({ ...env, LEAGUE_SUBMISSIONS_BUCKET: env[bucket] });
    if (!config) throw new Error(`Missing credentials or ${bucket}`);
    const headers = { "content-type": type, "if-none-match": "*" };
    const options = { key, expiresIn: 300, now: Date.now() };
    const put = await presign(config, { ...options, method: "PUT", headers });
    const result = await send(new Request(put, { method: "PUT", body: bytes, headers, redirect: "error", signal: AbortSignal.timeout(60_000) }));
    await result.body?.cancel();
    if (result.ok) return;
    if (result.status !== 412) throw new Error(`Storage PUT failed (${result.status})`);
    const get = await presign(config, { ...options, method: "GET" });
    const stored = await send(new Request(get, { redirect: "error", signal: AbortSignal.timeout(60_000) }));
    if (!stored.ok || stored.headers.get("content-type") !== type || !Buffer.from(await stored.arrayBuffer()).equals(Buffer.from(bytes))) {
      throw new Error("Existing storage object differs");
    }
  };
}
