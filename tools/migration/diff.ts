import { photoLimits, photoTypes } from "../../packages/shared/src/lib/profile-photo";
import type { Document, Snapshot } from "./archive";
import { fileRef } from "./mapping";
import type { Pair } from "./reads";

/** JSON Pointer locations, without the compared values (which can be private). Array order matters. */
export type Difference = { pointer: string; kind: "missing on API" | "extra on API" | "type" | "value" };

function type(value: unknown) {
  return value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
}

export function* differences(left: unknown, right: unknown, pointer = ""): Generator<Difference> {
  if (left === right) return;
  if (type(left) !== type(right)) {
    yield { pointer, kind: "type" };
    return;
  }
  if (!left || !right || typeof left !== "object" || typeof right !== "object") {
    yield { pointer, kind: "value" };
    return;
  }
  for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
    const path = pointer + "/" + key.replaceAll("~", "~0").replaceAll("/", "~1");
    if (!Object.hasOwn(left, key)) yield { pointer: path, kind: "extra on API" };
    else if (!Object.hasOwn(right, key)) yield { pointer: path, kind: "missing on API" };
    else yield* differences(Reflect.get(left, key), Reflect.get(right, key), path);
  }
}

type Send = (request: Request) => Promise<Response>;

export async function photoIndex(snapshot: Snapshot) {
  const metadata = await snapshot.rows("_storage"), byOwner = new Map<string, Document>();
  for await (const profile of snapshot.documents("memberProfiles")) {
    const ref = fileRef("memberProfiles", profile);
    if (!ref) continue;
    const file = metadata.get(ref.id);
    const owner = String(profile.ownerId);
    if (!file || byOwner.has(owner)) throw new Error("Missing or ambiguous profile photo");
    byOwner.set(owner, file);
  }
  return byOwner;
}

async function image(url: URL, file: Document, request: Send) {
  const response = await request(new Request(url, {
    credentials: "omit", redirect: "error", signal: AbortSignal.timeout(15_000),
  }));
  const type = response.headers.get("content-type");
  if (response.status !== 200 || !response.body || type !== file.contentType || !photoTypes.some((allowed) => type === allowed)) {
    await response.body?.cancel();
    throw new Error("Photo unavailable");
  }
  const hash = new Bun.CryptoHasher("sha256"), reader = response.body.getReader();
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > photoLimits.maxBytes || size > Number(file.size)) {
      await reader.cancel();
      return false;
    }
    hash.update(value);
  }
  return size > 0 && size === file.size && hash.digest("base64") === file.sha256;
}

/** Never send credentials or follow arbitrary response URLs (including third-party avatars). */
export async function samePhoto(pair: Pair, pointer: string, left: unknown, right: unknown, request: Send, index?: Map<string, Document>) {
  if (!pair.photoBucket || !index) return false;
  const page = pair.name === "dashboard:members" && /^\/rows\/(\d+)\/photo$/.exec(pointer);
  if (!page && !(pointer === "/photo" && (pair.name === "dashboard:viewer" || pair.name === "cards:mine"))) return false;
  function row(value: unknown) {
    if (page && value && typeof value === "object" && "rows" in value && Array.isArray(value.rows)) value = value.rows[Number(page[1])];
    if (!value || typeof value !== "object" || !("photo" in value) || typeof value.photo !== "string") return;
    if (pair.name !== "cards:mine" && !("photoUploaded" in value && value.photoUploaded === true)) return;
    const owner = Reflect.get(value, pair.name === "dashboard:viewer" ? "id" : "ownerId");
    if (typeof owner === "string" && /^[\w-]+$/.test(owner)) return { owner, photo: value.photo };
  }
  const before = row(left), after = row(right);
  if (!before || !after || before.owner !== after.owner) return false;
  const file = index.get(before.owner);
  if (!file) return false;
  try {
    const source = new URL(before.photo), target = new URL(after.photo);
    if (source.origin !== new URL(pair.convex.url).origin || !/^\/api\/storage\/[\w+/=-]+$/.test(source.pathname)) return false;
    if (target.origin + target.pathname !== `${pair.photoBucket}/photos/${before.owner}/${file._id}` ||
      !target.searchParams.get("X-Amz-Signature")) return false;
    if ([source, target].some((url) => url.username || url.password || url.hash)) return false;
    const [a, b] = await Promise.all([image(source, file, request), image(target, file, request)]);
    return a && b;
  } catch {
    return false; // Transport errors may contain signed URLs.
  }
}
