import { and, inArray, isNull, lt } from "drizzle-orm";
import { t } from "elysia";
import { pendingFileLifetime } from "../../../packages/shared/src/lib/assignment";
import { presign } from "../../../packages/shared/src/lib/s3-sign";
import { memberProfiles } from "../../db/schema/members";
import { submissionFiles } from "../../db/schema/programs";
import { mutation, runMutation } from "../../functions";
import type { JobCtx } from "../../jobs/handlers";
import { exactStorageKey, storedFileInUse } from "../members/photos";

const batch = 200;
const queue = "assignments.cleanupUploads";
const purgeQueue = { photos: "photos.purge", submissions: "assignments.purgeFiles" } as const;

// The hourly run drains expired pending rows and starts a separate bounded scan of each configured bucket.
// Delayed checks from individual presigns still work and never need to list storage.
export const cleanupUploads = mutation({
  internal: true,
  args: t.Object({ key: t.Optional(t.String()), pendingBefore: t.Optional(t.Number()) }),
  handler: async (ctx, { key, pendingBefore }) => {
    if (key !== undefined) {
      if ((key.startsWith("photos/") || key.startsWith("submissions/")) && exactStorageKey(key) && !await storedFileInUse(ctx.db, key)) {
        await ctx.scheduler.runAfter(0, key.startsWith("photos/") ? "photos.purge" : "assignments.purgeFiles", { keys: [key] });
      }
      return null;
    }
    const cutoff = pendingBefore ?? Date.now() - pendingFileLifetime;
    const expired = await ctx.db.select({ id: submissionFiles.id }).from(submissionFiles)
      .where(and(isNull(submissionFiles.submissionId), lt(submissionFiles.createdAt, cutoff)))
      .orderBy(submissionFiles.createdAt, submissionFiles.id).limit(batch);
    if (expired.length) {
      const files = await ctx.db.delete(submissionFiles).where(inArray(submissionFiles.id, expired.map((row) => row.id)))
        .returning({ key: submissionFiles.storageId });
      await ctx.scheduler.runAfter(0, "assignments.purgeFiles", { keys: files.map((row) => row.key) });
      if (expired.length === batch) await ctx.scheduler.runAfter(0, queue, { pendingBefore: cutoff });
    }
    if (pendingBefore === undefined) {
      if (ctx.config.photoBucket) await ctx.scheduler.runAfter(0, queue, { scope: "photos", cutoff });
      if (ctx.config.assignmentBucket) await ctx.scheduler.runAfter(0, queue, { scope: "submissions", cutoff });
    }
    return null;
  },
});

// A page's purges and its continuation commit together. The purge jobs recheck for a claim made since this read.
const queuePage = mutation({
  internal: true,
  args: t.Object({
    scope: t.Union([t.Literal("photos"), t.Literal("submissions")]), cutoff: t.Number(),
    keys: t.Array(t.String()), next: t.Optional(t.String()),
  }),
  handler: async (ctx, { scope, cutoff, keys, next }) => {
    if (keys.length) {
      const claimed = new Set<string | null>();
      for (const { key } of await ctx.db.select({ key: memberProfiles.photoStorageId }).from(memberProfiles)
        .where(inArray(memberProfiles.photoStorageId, keys))) claimed.add(key);
      for (const { key } of await ctx.db.select({ key: submissionFiles.storageId }).from(submissionFiles)
        .where(inArray(submissionFiles.storageId, keys))) claimed.add(key);
      const unused = keys.filter((key) => !claimed.has(key));
      if (unused.length) await ctx.scheduler.runAfter(0, purgeQueue[scope], { keys: unused });
    }
    if (next) await ctx.scheduler.runAfter(0, queue, { scope, cutoff, cursor: next });
  },
});

export async function runUploadCleanup(ctx: JobCtx, { key, pendingBefore, scope, cutoff, cursor }: Record<string, unknown>) {
  if (scope !== "photos" && scope !== "submissions") {
    return runMutation(ctx, null, cleanupUploads, { key, pendingBefore });
  }
  const bucket = scope === "photos" ? ctx.config.photoBucket : ctx.config.assignmentBucket;
  if (!bucket) throw new Error(`No bucket configured for the ${scope} scan`);
  if (typeof cutoff !== "number") throw new Error("Upload scan is missing its cutoff");
  const prefix = `${scope}/`;
  ctx.signal.throwIfAborted();
  const page = await Bun.S3Client.list({ prefix, maxKeys: batch, continuationToken: typeof cursor === "string" ? cursor : undefined }, bucket);
  ctx.signal.throwIfAborted();
  const keys: string[] = [];
  for (const { key, lastModified } of page.contents ?? []) {
    if (key.startsWith(prefix) && exactStorageKey(key) && lastModified && Date.parse(lastModified) < cutoff) keys.push(key);
  }
  await runMutation(ctx, null, queuePage, { scope, cutoff, keys, next: page.nextContinuationToken });
}

export async function purgeFiles({ db, config, signal }: JobCtx, data: Record<string, unknown>) {
  const bucket = config.assignmentBucket;
  const shared = bucket && [config.photoBucket, config.leagueBucket].some((other) => other?.endpoint === bucket.endpoint && other.bucket === bucket.bucket);
  for (const key of Array.isArray(data.keys) ? data.keys : []) {
    if (typeof key !== "string" || !exactStorageKey(key)) continue;
    // #8 also sends older rows' <owner>/<file> keys. Those are unambiguous only in a dedicated assignment bucket.
    if (!key.startsWith("submissions/") && (shared || !/^[^/]+\/[^/]+$/.test(key) || /^(photos|league|withdrawal)\//.test(key))) continue;
    if (!bucket) throw new Error("ASSIGNMENT_SUBMISSIONS_BUCKET is not configured for the file purge");
    const url = await presign(bucket, { method: "DELETE", key, expiresIn: 60, now: Date.now() });
    // A refused attachment can be retried under a valid name before the job runs.
    if (await db.transaction((tx) => storedFileInUse(tx, key))) continue;
    const response = await fetch(url, { method: "DELETE", signal });
    if (!response.ok && response.status !== 404) throw new Error(`R2 answered ${response.status} deleting an assignment file`);
  }
}
