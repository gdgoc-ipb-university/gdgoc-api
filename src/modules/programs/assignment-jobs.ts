import { and, inArray, isNull, lt } from "drizzle-orm";
import { t } from "elysia";
import { pendingFileLifetime } from "../../../packages/shared/src/lib/assignment";
import { presign } from "../../../packages/shared/src/lib/s3-sign";
import { submissionFiles } from "../../db/schema/programs";
import { mutation } from "../../functions";
import type { JobCtx } from "../../jobs/handlers";
import { storedFileInUse } from "../members/photos";

// Convex's cleanupUploads. An hourly batch collects expired pending attachments. Each presign
// also schedules a check for its key, so closed tabs can be cleaned up without listing a bucket.
export const cleanupUploads = mutation({
  internal: true,
  args: t.Object({ key: t.Optional(t.String()) }),
  handler: async (ctx, { key }) => {
    if (key) {
      if ((key.startsWith("photos/") || key.startsWith("submissions/")) && !await storedFileInUse(ctx.db, key)) {
        await ctx.scheduler.runAfter(0, key.startsWith("photos/") ? "photos.purge" : "assignments.purgeFiles", { keys: [key] });
      }
      return null;
    }
    const cutoff = Date.now() - pendingFileLifetime;
    const expired = await ctx.db.select({ id: submissionFiles.id }).from(submissionFiles)
      .where(and(isNull(submissionFiles.submissionId), lt(submissionFiles.createdAt, cutoff)))
      .orderBy(submissionFiles.createdAt, submissionFiles.id).limit(200);
    if (expired.length) {
      const files = await ctx.db.delete(submissionFiles).where(inArray(submissionFiles.id, expired.map((row) => row.id)))
        .returning({ key: submissionFiles.storageId });
      await ctx.scheduler.runAfter(0, "assignments.purgeFiles", { keys: files.map((row) => row.key) });
    }
    return null;
  },
});

export async function purgeFiles({ db, config, signal }: JobCtx, data: Record<string, unknown>) {
  const bucket = config.assignmentBucket;
  if (!bucket) return;
  for (const key of Array.isArray(data.keys) ? data.keys : []) {
    if (typeof key !== "string" || !key.startsWith("submissions/") || key.includes("..")) continue;
    // A refused attachment can be retried under a valid name before the job runs.
    if (await db.transaction((tx) => storedFileInUse(tx, key))) continue;
    const url = await presign(bucket, { method: "DELETE", key, expiresIn: 60, now: Date.now() });
    const response = await fetch(url, { method: "DELETE", signal });
    if (!response.ok && response.status !== 404) throw new Error(`R2 answered ${response.status} deleting an assignment file`);
  }
}
