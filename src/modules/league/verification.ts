import { fileFormats, imageProblem, matchesFormat, type FileField, type FileFormat } from "../../../packages/shared/src/lib/league-submission";
import { imageFacts } from "../../../packages/shared/src/lib/profile-photo";
import { presign, type BucketConfig } from "../../../packages/shared/src/lib/s3-sign";
import type { ActionCtx } from "../../functions";
import { reserveCopy } from "./objects";
import { fail } from "./writer";

type Upload = { key: string; format: FileFormat; size: number };
const retry = (): never => fail("RETRY", "Penyimpanan berkas tidak menjawab. Coba lagi.");

async function storage(config: BucketConfig, method: "HEAD" | "PUT" | "GET", key: string, headers: Record<string, string> = {}, signal?: AbortSignal) {
  const url = await presign(config, { method, key, headers, expiresIn: 60, now: Date.now() });
  const timeout = AbortSignal.timeout(30_000);
  const response = await fetch(url, { method, headers, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout }).catch(retry);
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 404) fail("RETRY", "Berkasmu belum sampai. Unggah ulang.");
    fail("RETRY", `Penyimpanan berkas menjawab ${response.status}. Coba lagi.`);
  }
  return response;
}

// A CopyObject can return HTTP 200 with an embedded error. Read the complete small result, not just the status.
async function copyObject(config: BucketConfig, upload: Upload, etag: string, key: string) {
  const response = await storage(config, "PUT", key, {
    "x-amz-copy-source": `/${config.bucket}/${upload.key.split("/").map(encodeURIComponent).join("/")}`,
    "x-amz-copy-source-if-match": etag,
    "x-amz-metadata-directive": "REPLACE",
    "content-type": fileFormats[upload.format].type,
  });
  const reader = response.body?.getReader();
  if (!reader) return retry();
  let xml = "";
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read().catch(retry);
    if (done) break;
    if (xml.length + value.length > 8192) { await reader.cancel(); retry(); }
    xml += decoder.decode(value, { stream: true });
  }
  if (!/<CopyObjectResult[\s>]/.test(xml) || !xml.includes("<ETag>") || !xml.trimEnd().endsWith("</CopyObjectResult>")) retry();
}

// Skip JPEG metadata without keeping it. A segment, even its length or SOF, can straddle two ranges.
// Keep at most the ten bytes needed at the next marker (the same SOF markers as imageFacts).
function jpegHeader() {
  const marker = new Uint8Array(10);
  const view = new DataView(marker.buffer);
  let skip = 2, used = 0;
  return (bytes: Uint8Array) => {
    let at = 0;
    while (at < bytes.length) {
      if (skip) {
        const count = Math.min(skip, bytes.length - at);
        skip -= count;
        at += count;
        continue;
      }
      marker[used++] = bytes[at++];
      if (used < marker.length) continue;
      if (marker[0] !== 0xff) return null;
      const kind = marker[1];
      if (kind >= 0xc0 && kind <= 0xcf && kind !== 0xc4 && kind !== 0xc8 && kind !== 0xcc) {
        return { height: view.getUint16(5), width: view.getUint16(7) };
      }
      const length = kind === 0xff ? 1 : kind === 1 || (kind >= 0xd0 && kind <= 0xd8) ? 2 : 2 + view.getUint16(2);
      if (length < used) marker.copyWithin(0, length);
      skip = Math.max(0, length - used);
      used = Math.max(0, used - length);
    }
    return undefined;
  };
}

// R2 doesn't promise a full-object SHA-256 on HEAD. Bound even a buffered transport to one 1 MiB range,
// hash each chunk exactly once, and read only header ranges until a poster's dimensions are known.
export async function verify(config: BucketConfig, key: string, field: FileField, { size, format }: Upload, signal?: AbortSignal) {
  const hash = new Bun.CryptoHasher("sha256");
  const head = new Uint8Array(24);
  const jpeg = field.image && format === "jpg" ? jpegHeader() : null;
  let dimensions: { width: number; height: number } | null | undefined;
  for (let start = 0; start < size;) {
    signal?.throwIfAborted();
    const first = start === 0;
    const checkingImage = field.image && dimensions === undefined;
    const limit = checkingImage ? (jpeg ? 65536 : head.length) : 1024 * 1024;
    const end = Math.min(start + limit, size) - 1;
    const response = await storage(config, "GET", key, { range: `bytes=${start}-${end}` }, signal);
    if (response.status !== 206 || response.headers.get("content-range") !== `bytes ${start}-${end}/${size}` || !response.body) {
      await response.body?.cancel();
      return retry();
    }
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read().catch(retry);
      if (done) break;
      if (start + value.length > end + 1) { await reader.cancel(); return retry(); }
      if (start < head.length) head.set(value.subarray(0, head.length - start), start);
      if (jpeg && dimensions === undefined) dimensions = jpeg(value);
      hash.update(value);
      start += value.length;
    }
    if (start !== end + 1) return retry();
    if (first && !matchesFormat(format, head.subarray(0, start))) return { error: `Isi berkas ini bukan ${fileFormats[format].label}. Simpan ulang dalam format itu, lalu unggah lagi.` };
    if (checkingImage) {
      if (jpeg && dimensions === undefined && start < size) continue;
      dimensions = jpeg ? dimensions ?? null : imageFacts(head.subarray(0, start));
      const error = imageProblem(field, dimensions);
      if (error) return { error };
    }
  }
  return { size, sha256: hash.digest("hex") };
}

/** The browser can replay its PUT. Check and retain only the private snapshot, never a later copy of the writable key. */
export async function snapshot(ctx: ActionCtx, config: BucketConfig, field: FileField, upload: Upload) {
  const { headers } = await storage(config, "HEAD", upload.key);
  const etag = headers.get("etag");
  if (!etag || !headers.has("content-length")) return retry();
  const size = Number(headers.get("content-length"));
  if (size > field.maxBytes) return { error: `${field.label} melebihi batas ukurannya.` };
  if (size !== upload.size) return { error: "Berkas yang sampai tidak utuh. Unggah ulang." };
  const copy = await ctx.runMutation(reserveCopy, {});
  await copyObject(config, upload, etag, copy.key);
  return { copy };
}

// Registration documents and withdrawal statements do not participate in the works hand-in.
export async function readBack(ctx: ActionCtx, config: BucketConfig, field: FileField, upload: Upload) {
  const { copy, error } = await snapshot(ctx, config, field, upload);
  if (!copy) return { error };
  const result = await verify(config, copy.key, field, upload);
  return result.error ? result : { ...result, copy };
}
