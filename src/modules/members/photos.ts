import { eq } from "drizzle-orm";
import { Elysia, t } from "elysia";
import { pendingFileLifetime } from "../../../packages/shared/src/lib/assignment";
import { imageFacts, photoLimits, photoProblem, photoTypes } from "../../../packages/shared/src/lib/profile-photo";
import { type BucketConfig, presign } from "../../../packages/shared/src/lib/s3-sign";
import type { Config } from "../../config";
import type { Tx } from "../../db/client";
import { memberProfiles } from "../../db/schema/members";
import { submissionFiles } from "../../db/schema/programs";
import { action, ApiError, mutation, type MutationCtx } from "../../functions";
import type { JobCtx } from "../../jobs/handlers";
import { type RouteDeps, serve } from "../../routes";
import { logAccess } from "../access/access-log";
import { accountAccess, requireMember, requireNotProtected, requirePermission, unauthenticated } from "../access/permissions";
import { patchProfile } from "./counts";
import { profileOf } from "./members";

// A member's own photo (gdgoc-web#146), from convex/photos.ts, in an R2 bucket of its own (MEMBER_PHOTOS_BUCKET) where
// Convex kept it in its storage. The browser uploads to a presigned address under `photos/<ownerId>/`; `set` reads the
// file back and checks it as Convex's action did. Every file that leaves a profile, or is refused, is deleted by the
// worker's `photos.purge` job, sent in the same transaction.

type Profile = typeof memberProfiles.$inferSelect;

const hour = 3_600_000;
/** How long an upload address works, as the league's do. */
const uploadSeconds = 5 * 60;

/** Where a member's uploads go, so an upload can only ever name its own member's file. */
const folderOf = (ownerId: string) => `photos/${ownerId}/`;

const notFound = () => new ApiError("NOT_FOUND", "Foto tidak ditemukan. Unggah ulang fotomu.", 404);
const uploadsOff = () => new ApiError("UPLOADS_OFF", "Penyimpanan berkas belum siap.", 503);

/**
 * A member's photo wherever their image shows (gdgoc-web#146): their own upload, else the Google photo from sign-in, else
 * null for the pixel initial. An upload's address is signed for two hours from the start of the current hour, so it
 * stays the same for an hour and the browser keeps the image cached.
 */
export async function photoUrl(config: Config, profile: Pick<Profile, "photoStorageId"> | null, image: string | null | undefined) {
  if (profile?.photoStorageId && config.photoBucket) {
    const now = Math.floor(Date.now() / hour) * hour;
    return presign(config.photoBucket, { method: "GET", key: profile.photoStorageId, expiresIn: 2 * 3600, now });
  }
  return image ?? null;
}

/** The path-style signer drops empty segments, and URLs normalize dot segments. Never delete a different object. */
export const exactStorageKey = (key: string) => !/(?:^|\/)\.{0,2}(?:\/|$)/.test(key);

/** Whether a stored file already belongs to a profile or an assignment submission, so it is never claimed twice. */
export async function storedFileInUse(db: Tx, key: string) {
  const [photo] = await db.select({ id: memberProfiles.id }).from(memberProfiles).where(eq(memberProfiles.photoStorageId, key)).limit(1);
  if (photo) return true;
  const [file] = await db.select({ id: submissionFiles.id }).from(submissionFiles).where(eq(submissionFiles.storageId, key)).limit(1);
  return Boolean(file);
}

/** Takes a profile's uploaded photo off it and has its file deleted, so the Google photo shows again. */
export async function clearPhoto(ctx: MutationCtx, profile: Profile) {
  if (!profile.photoStorageId) return false;
  await patchProfile(ctx.db, profile.id, { photoStorageId: null, photoUploadedAt: null });
  await ctx.scheduler.runAfter(0, "photos.purge", { keys: [profile.photoStorageId] });
  return true;
}

/**
 * An address the caller's browser uploads one photo to, for five minutes. The signature covers the type and the exact
 * size, so R2 refuses any other file; the size and format are checked now, and the file itself again by `set`.
 */
export const uploadUrl = mutation({
  args: t.Object({ type: t.String(), size: t.Integer() }),
  handler: async (ctx, { type, size }) => {
    const { user } = await requireMember(ctx);
    const bucket = ctx.config.photoBucket;
    if (!bucket) throw uploadsOff();
    // Before the upload only the size and the format are known; the pixel size is checked on the file.
    const declared = photoTypes.find((each) => each === type);
    const problem = photoProblem(size, declared ? { type: declared, width: photoLimits.minEdge, height: photoLimits.minEdge } : null);
    if (problem) throw new ApiError("VALIDATION", problem);
    const key = `${folderOf(user.id)}${crypto.randomUUID()}`;
    const url = await presign(bucket, { method: "PUT", key, expiresIn: uploadSeconds, now: Date.now(), headers: { "content-type": type, "content-length": String(size) } });
    await ctx.scheduler.runAfter(pendingFileLifetime, "assignments.cleanupUploads", { key });
    return { key, url };
  },
});

/** What R2 holds under `key`: its size, its stored type and, when it is small enough, the format and pixel size its bytes say. */
async function readBack(bucket: BucketConfig, key: string) {
  const response = await fetch(await presign(bucket, { method: "GET", key, expiresIn: 60, now: Date.now() }));
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`R2 answered ${response.status} reading a photo upload`);
  const type = response.headers.get("content-type") ?? undefined;
  const declared = Number(response.headers.get("content-length"));
  if (declared > photoLimits.maxBytes) {
    await response.body?.cancel();
    return { size: declared, type, facts: null };
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { size: bytes.length, type, facts: bytes.length > photoLimits.maxBytes ? null : imageFacts(bytes) };
}

const facts = t.Object({ type: t.String(), width: t.Number(), height: t.Number() });

/** Records what `set` found: a usable upload replaces the caller's photo; a refused one is deleted and its reason returned. */
export const attach = mutation({
  internal: true,
  args: t.Object({
    key: t.String(),
    file: t.Union([t.Null(), t.Object({ size: t.Number(), type: t.Optional(t.String()), facts: t.Union([t.Null(), facts]) })]),
  }),
  handler: async (ctx, { key, file }): Promise<{ error?: string }> => {
    const { profile } = await requireMember(ctx);
    if (profile.photoStorageId === key) return {};
    if (!file || !key.startsWith(folderOf(profile.ownerId)) || await storedFileInUse(ctx.db, key)) throw notFound();
    const problem = photoProblem(file.size, file.facts, file.type);
    if (problem) {
      await ctx.scheduler.runAfter(0, "photos.purge", { keys: [key] });
      return { error: problem };
    }
    await clearPhoto(ctx, profile);
    await patchProfile(ctx.db, profile.id, { photoStorageId: key, photoUploadedAt: Date.now() });
    return {};
  },
});

/**
 * Makes an upload the caller's photo. The format and pixel size come from the file's own bytes, read back from R2, not
 * from what the browser said. Only the caller's own uploads are read; any other key is "not found" without a request.
 */
export const set = action({
  args: t.Object({ key: t.String() }),
  handler: async (ctx, { key }): Promise<{ error?: string }> => {
    if (!ctx.identity) throw unauthenticated();
    const bucket = ctx.config.photoBucket;
    if (!bucket) throw uploadsOff();
    const own = key.startsWith(folderOf(ctx.identity.subject)) && !key.includes("..");
    return ctx.runMutation(attach, { key, file: own ? await readBack(bucket, key) : null });
  },
});

/** The caller removes their own photo; the file is deleted and the Google photo or initial shows again. */
export const remove = mutation({
  args: t.Object({}),
  handler: async (ctx) => {
    const { profile } = await requireMember(ctx);
    await clearPhoto(ctx, profile);
    return null;
  },
});

/**
 * Holders of `members.manage` remove a member's photo, for example one that is not a face, under the rule of blocking a
 * card: only owners act on accounts that change other people's access, and no one on an owner or on themselves. Logged
 * as a `photo` change.
 */
export const removeFor = mutation({
  args: t.Object({ ownerId: t.String() }),
  handler: async (ctx, { ownerId }) => {
    const actor = await requirePermission(ctx, "members.manage");
    if (ownerId === actor.user.id) throw new ApiError("OWN_PHOTO", "Hapus fotomu sendiri dari halaman Profil.");
    const profile = await profileOf(ctx.db, ownerId);
    if (!profile?.completedAt) throw new ApiError("NOT_FOUND", "Member tidak ditemukan.", 404);
    if ((await accountAccess(ctx, ownerId))?.role === "owner") throw new ApiError("OWNER_PHOTO", "Foto pemilik tidak bisa dihapus dari dashboard.", 403);
    await requireNotProtected(ctx, actor, ownerId, profile);
    if (await clearPhoto(ctx, profile)) await logAccess(ctx, { actorId: actor.user.id, targetId: ownerId, change: "photo", from: "uploaded", to: "removed" });
    return null;
  },
});

/**
 * The `photos.purge` job: deletes photos a newer upload replaced, refused uploads and removed photos from the bucket.
 * R2 answers a delete of a key already gone with 204, so a retry is harmless; any other failure throws and pg-boss
 * tries again, then alerts. A missing worker bucket is a failure too: the API already promised to delete the photo.
 */
export async function purgePhotos({ db, config, signal }: JobCtx, data: Record<string, unknown>) {
  const bucket = config.photoBucket;
  for (const key of Array.isArray(data.keys) ? data.keys : []) {
    if (typeof key !== "string" || !key.startsWith("photos/") || !exactStorageKey(key)) continue;
    if (!bucket) throw new Error("MEMBER_PHOTOS_BUCKET is not configured for the photo purge");
    const url = await presign(bucket, { method: "DELETE", key, expiresIn: 60, now: Date.now() });
    // Catch a claim made since listing. The database check and R2 delete are not a single atomic operation.
    if (await db.transaction((tx) => storedFileInUse(tx, key))) continue;
    const response = await fetch(url, { method: "DELETE", signal });
    if (!response.ok && response.status !== 404) throw new Error(`R2 answered ${response.status} deleting a photo`);
  }
}

export const photosRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/photos" })
  .post("/uploadUrl", serve(deps, uploadUrl), { body: uploadUrl.args, detail: { tags: ["Members"] } })
  .post("/set", serve(deps, set), { body: set.args, detail: { tags: ["Members"] } })
  .post("/remove", serve(deps, remove), { body: remove.args, detail: { tags: ["Members"] } })
  .post("/removeFor", serve(deps, removeFor), { body: removeFor.args, detail: { tags: ["Members"] } });
