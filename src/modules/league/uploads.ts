import { and, count, eq, gt } from "drizzle-orm";
import { t } from "elysia";
import { leagueUploads } from "../../db/schema/league";
import { action, mutation, query, runMutation, type ActionCtx } from "../../functions";
import type { JobHandler } from "../../jobs/handlers";
import { finishHandoff } from "./submissions";
import { checkingWork, copyArg, keepCopy, temporaryKey } from "./objects";
import { snapshot, verify } from "./verification";
import { myTeam } from "./manage";
import { fail, requireSubmissionWindow, writer } from "./writer";
import {
  fileFormats, fileProblem, formatOf, leagueWorks, signedUrlSeconds, submissionLimits, workField, type FileFormat,
} from "../../../packages/shared/src/lib/league-submission";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { presign } from "../../../packages/shared/src/lib/s3-sign";

const notReady = "Unggahan berkas belum siap. Tautan tetap bisa disimpan; coba unggah lagi nanti.";

/** The file field of the team's category, or a refusal. */
function fileField(track: Parameters<typeof workField>[0], key: string) {
  const field = workField(track, key);
  if (field?.kind !== "file") fail("VALIDATION", "Butir ini bukan berkas kategori timmu.");
  return field;
}

/** A stored upload as the form shows it before it is saved: the shape `worksOf` gives a file of the submission. */
const storedFile = (upload: typeof leagueUploads.$inferSelect) => ({ field: upload.field, uploadId: upload.id, name: upload.name, size: upload.size, type: upload.type, sha256: upload.sha256 ?? "", uploadedAt: upload.checkedAt ?? upload.createdAt });
type Settled = { error?: string; checking?: true; file?: ReturnType<typeof storedFile> };

// A pending grant has no confirmation time. Once stamped, its key is private and cannot be re-signed.
function result(upload: typeof leagueUploads.$inferSelect): Settled | null {
  if (upload.status === "rejected") return { error: upload.error ?? "Berkas ini ditolak. Unggah ulang." };
  if (upload.status === "stored") return { file: storedFile(upload) };
  return checkingWork(upload) ? { checking: true, file: storedFile(upload) } : null;
}

const requestArgs = t.Object({
  field: t.String(), name: t.String(), type: t.String(), size: t.Number(),
  requestId: t.Optional(t.String({ minLength: 16, maxLength: 64, pattern: "^[a-zA-Z0-9_-]+$" })),
});

/** Checks the captain, the window, the field and the file's declared type and size, then records a pending upload. */
export const claim = mutation({
  internal: true,
  args: requestArgs,
  handler: async (ctx, args) => {
    const { user, team } = await writer(ctx);
    if (!ctx.config.leagueBucket) fail("UPLOADS_OFF", notReady);
    const field = fileField(team.track, args.field);
    const problem = fileProblem(field, args.type, args.size);
    if (problem) fail("VALIDATION", problem);
    const now = Date.now();
    const format = formatOf(field, args.type)!;
    const name = Array.from(args.name).filter((ch) => ch.charCodeAt(0) >= 32).join("").trim().slice(0, 200) || `${field.key}.${fileFormats[format].extension}`;
    // This lookup and insert share a serializable transaction. A lost response must not spend another grant.
    if (args.requestId) {
      const [prior] = await ctx.db.select().from(leagueUploads).where(and(eq(leagueUploads.teamId, team.id),
        eq(leagueUploads.createdBy, user.id), eq(leagueUploads.requestId, args.requestId)));
      if (prior) {
        if (prior.status !== "pending" || prior.checkedAt !== null || prior.field !== field.key || prior.name !== name ||
          prior.type !== args.type || prior.size !== args.size || now - prior.createdAt >= 3_600_000 - signedUrlSeconds * 1000) {
          fail("CONFLICT", "Pilih ulang berkas untuk membuat unggahan baru.");
        }
        return { uploadId: prior.id, key: prior.key };
      }
    }
    const [recent] = await ctx.db.select({ total: count() }).from(leagueUploads)
      .where(and(eq(leagueUploads.teamId, team.id), gt(leagueUploads.createdAt, now - submissionLimits.windowMs)));
    if (recent.total >= submissionLimits.uploadsPerHour) fail("RATE_LIMITED", "Timmu terlalu sering mengunggah. Coba lagi sebentar lagi.");
    const key = await temporaryKey(ctx, "incoming");
    const [{ uploadId }] = await ctx.db.insert(leagueUploads).values({ requestId: args.requestId, teamId: team.id, season: leagueSeason, field: field.key, format, key, name, type: args.type, size: args.size, status: "pending", createdBy: user.id, createdAt: now }).returning({ uploadId: leagueUploads.id });
    return { uploadId, key };
  },
});

/**
 * Gives the captain an address to upload one file to, for five minutes. The signature covers the content type and the
 * exact size the server accepted, so the bucket refuses anything else. `confirm` must follow the upload.
 */
export const request = action({
  args: requestArgs,
  handler: async (ctx, args): Promise<{ uploadId: string; url: string }> => {
    const { uploadId, key } = await ctx.runMutation(claim, args);
    const config = ctx.config.leagueBucket;
    if (!config) fail("UPLOADS_OFF", notReady);
    const url = await presign(config, { method: "PUT", key, expiresIn: signedUrlSeconds, now: Date.now(), headers: { "content-type": args.type, "content-length": String(args.size) } });
    return { uploadId, url };
  },
});

/** A pending upload of the caller's team, for its captain: where the object is and what it must be. */
export const pending = query({
  internal: true,
  args: t.Object({ uploadId: t.String() }),
  handler: async (ctx, { uploadId }) => {
    const { user, team } = await myTeam(ctx);
    const [upload] = await ctx.db.select().from(leagueUploads).where(eq(leagueUploads.id, uploadId));
    if (!upload || upload.teamId !== team.id || team.captainId !== user.id) fail("NOT_FOUND", "Unggahan ini tidak ditemukan.");
    return { key: upload.key, field: upload.field, format: upload.format as FileFormat, size: upload.size, track: team.track, result: result(upload) };
  },
});

async function finish(ctx: ActionCtx, uploadId: string): Promise<Settled> {
  const upload = await ctx.runQuery(pending, { uploadId });
  if (upload.result) return upload.result;
  requireSubmissionWindow(ctx);
  const config = ctx.config.leagueBucket;
  if (!config) fail("UPLOADS_OFF", notReady);
  return ctx.runMutation(settle, { uploadId, ...(await snapshot(ctx, config, fileField(upload.track, upload.field), upload)) });
}

// Share one in-flight storage operation per authenticated caller and upload in the API process.
// Start the ownership/status lookup inside the flight so a delayed lookup cannot start a second copy.
const confirmations = new Map<string, Promise<Settled>>();
export const confirm = action({
  args: t.Object({ uploadId: t.String() }),
  handler: async (ctx, { uploadId }): Promise<Settled> => {
    if (!ctx.identity) return finish(ctx, uploadId);
    const key = JSON.stringify([ctx.identity.subject, uploadId]);
    const active = confirmations.get(key);
    if (active) return active;
    const work = finish(ctx, uploadId).finally(() => confirmations.delete(key));
    confirmations.set(key, work);
    return work;
  },
});

/** Take ownership of the private snapshot and enqueue its only check in the same transaction. */
export const settle = mutation({
  internal: true,
  args: t.Object({ uploadId: t.String(), copy: copyArg, error: t.Optional(t.String()) }),
  handler: async (ctx, { uploadId, copy, error }): Promise<Settled> => {
    const { team } = await writer(ctx);
    const [upload] = await ctx.db.select().from(leagueUploads).where(eq(leagueUploads.id, uploadId));
    if (!upload || upload.teamId !== team.id) fail("NOT_FOUND", "Unggahan ini tidak ditemukan.");
    const previous = result(upload);
    if (previous) return previous;
    const checkedAt = ctx.receivedAt;
    if (!copy) {
      await ctx.db.update(leagueUploads).set({ status: "rejected", error, checkedAt }).where(eq(leagueUploads.id, uploadId));
      return { error };
    }
    const key = await keepCopy(ctx, copy);
    await ctx.db.update(leagueUploads).set({ key, checkedAt }).where(eq(leagueUploads.id, uploadId));
    await ctx.scheduler.runAfter(0, "leagueUploads.verify", { uploadId });
    return { checking: true, file: storedFile({ ...upload, checkedAt }) };
  },
});

const verified = mutation({
  internal: true,
  args: t.Object({ uploadId: t.String(), error: t.Optional(t.String()), sha256: t.Optional(t.String()) }),
  handler: async (ctx, { uploadId, error, sha256 }) => {
    const [upload] = await ctx.db.select().from(leagueUploads).where(eq(leagueUploads.id, uploadId));
    if (!upload || !checkingWork(upload)) return;
    if (error) await ctx.scheduler.runAfter(0, "leagueDocuments.purge", { keys: [upload.key] });
    await ctx.db.update(leagueUploads).set({ status: error ? "rejected" : "stored", error, sha256 }).where(eq(leagueUploads.id, uploadId));
    await finishHandoff(ctx, upload.teamId, uploadId);
  },
});

// Size and format are fixed on the grant. The only dimension rule is the shared poster field.
const workFiles = Object.values(leagueWorks).flat().filter((field) => field.kind === "file");
export const verifyUpload: JobHandler = async (ctx, { uploadId }) => {
  if (typeof uploadId !== "string") throw Error("Invalid verification job");
  const [upload] = await ctx.db.select().from(leagueUploads).where(eq(leagueUploads.id, uploadId));
  if (!upload || !checkingWork(upload)) return;
  const config = ctx.config.leagueBucket;
  if (!config) fail("RETRY", notReady);
  const field = workFiles.find((item) => item.key === upload.field);
  if (!field) throw Error("Unknown verification field");
  // Exceptions are not verdicts. Let pg-boss retry and alert, leaving the snapshot available to reconciliation.
  const outcome = await verify(config, upload.key, field, { key: upload.key, size: upload.size, format: upload.format as FileFormat }, ctx.signal);
  ctx.signal.throwIfAborted();
  await runMutation(ctx, null, verified, outcome.error ? { uploadId, error: outcome.error } : { uploadId, sha256: outcome.sha256 });
};
