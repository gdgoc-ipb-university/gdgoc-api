import { realpath, stat } from "node:fs/promises";
import { maxFileBytes } from "../../packages/shared/src/lib/assignment";
import { photoLimits } from "../../packages/shared/src/lib/profile-photo";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { nativeId, nativeTable } from "../../src/db/native-id";
import type { Document } from "./archive";
import { fileRef } from "./mapping";
import type { Row } from "./pg-changes";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

type Upload = { key: string; internalId: string; time: unknown; type: unknown; size: unknown };

export function objectId(photo: boolean, owner: unknown, key: string) {
  const prefix = `${photo ? "photos" : "submissions"}/${owner}/`;
  if (!key.startsWith(prefix) || typeof owner !== "string" || !/^[a-zA-Z0-9_-]+$/.test(owner)) throw new Error("Invalid object owner");
  const suffix = key.slice(prefix.length);
  const internalId = photo ? suffix : suffix.replace(/^\d{13}-/, "");
  if (uuid.test(internalId) && (photo || suffix !== internalId)) return { internalId };
  return { storageId: suffix, table: nativeTable(suffix) };
}

/** Never infer deletions from missing references. The export can contain unattached uploads. */
export class Files {
  private readonly uploads = new Map<string, Upload>();
  private readonly used = new Set<string>();
  private readonly table: number;

  constructor(base: Map<string, Document>, readonly target: Map<string, Document>) {
    // _storage isn't in _tables. Require a native example before minting new storage IDs.
    const first = base.keys().next().value ?? target.keys().next().value;
    this.table = first ? nativeTable(first) : 0;
    for (const rows of [base, target]) {
      for (const [id, row] of rows) {
        if (nativeTable(id) !== this.table || (target.has(id) && !isDeepStrictEqual(row, target.get(id)))) {
          throw new Error("Inconsistent immutable storage");
        }
      }
    }
  }

  reference(name: string, row: Row, key: unknown) {
    const photo = name === "memberProfiles";
    if (typeof key !== "string") throw new Error("Invalid object key");
    const ref = objectId(photo, row.ownerId, key);
    if (ref.internalId !== undefined) {
      const { internalId } = ref;
      const id = nativeId(this.table, Uint8Array.fromHex(internalId.replaceAll("-", "")));
      const upload = { key, internalId, time: photo ? row.photoUploadedAt : row.createdAt, type: row.contentType, size: row.size };
      if (this.uploads.has(id) && !isDeepStrictEqual(upload, this.uploads.get(id))) throw new Error("Ambiguous storage ID");
      this.uploads.set(id, upload);
      return id;
    }
    if (ref.table !== this.table) throw new Error("Invalid storage reference");
    return ref.storageId;
  }

  retain(name: string, row: Document) {
    const ref = fileRef(name, row);
    if (ref) this.used.add(ref.id);
  }

  async stage(directory: string, mirror?: string) {
    for (const id of this.used) {
      const upload = this.uploads.get(id);
      if (!upload) {
        if (!this.target.has(id)) throw new Error("Missing target storage");
        continue;
      }
      if (!mirror || typeof upload.time !== "number" || !Number.isFinite(upload.time)) throw new Error("Missing upload");
      const path = join(await realpath(mirror), upload.key);
      if (await realpath(path) !== path || await realpath(path + ".json") !== path + ".json") throw new Error("Unsafe file");
      const info = await stat(path);
      const limit = upload.type === undefined ? photoLimits.maxBytes : maxFileBytes;
      if (!info.isFile() || !info.size || info.size > limit || (await stat(path + ".json")).size > 4096) throw new Error("Invalid mirror");
      const { size, contentType, sha256 } = await Bun.file(path + ".json").json();
      const bytes = await Bun.file(path).arrayBuffer();
      if (bytes.byteLength !== size || new Bun.CryptoHasher("sha256").update(bytes).digest("base64") !== sha256 ||
          typeof contentType !== "string" || !contentType || /[\r\n]/.test(contentType) ||
          (upload.type !== undefined && (upload.type !== contentType || upload.size !== size))) throw new Error("Invalid upload");
      const row = { _id: id, _creationTime: upload.time, internalId: upload.internalId, size, contentType, sha256 };
      if (this.target.has(id)) {
        if (!isDeepStrictEqual(this.target.get(id), row)) throw new Error("Storage collision");
      } else {
        this.target.set(id, row);
        await Bun.write(join(directory, "_storage", id), bytes);
      }
    }
  }
}
