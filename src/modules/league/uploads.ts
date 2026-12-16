import { and, count, eq, gt } from "drizzle-orm";
import { t } from "elysia";
import { leagueUploads } from "../../db/schema/league";
import { action, mutation, query, type ActionCtx } from "../../functions";
import { copyArg, keepCopy, temporaryKey } from "./objects";
import { readBack } from "./verification";
import { myTeam } from "./manage";
import { fail, requireSubmissionWindow, writer } from "./writer";
import {
  fileFormats, fileProblem, formatOf, signedUrlSeconds, submissionLimits, workField, type FileFormat,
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
type Settled = { error?: string; file?: ReturnType<typeof storedFile> };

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
    return { key: upload.key, field: upload.field, format: upload.format as FileFormat, size: upload.size, status: upload.status, track: team.track, file: upload.status === "stored" ? storedFile(upload) : undefined };
  },
});

async function finish(ctx: ActionCtx, uploadId: string): Promise<Settled> {
  const upload = await ctx.runQuery(pending, { uploadId });
  if (upload.status !== "pending") return upload.file ? { file: upload.file } : { error: "Berkas ini ditolak. Unggah ulang." };
  requireSubmissionWindow(ctx);
  const config = ctx.config.leagueBucket;
  if (!config) fail("UPLOADS_OFF", notReady);
  return ctx.runMutation(settle, { uploadId, ...(await readBack(ctx, config, fileField(upload.track, upload.field), upload)) });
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

/** Records what `confirm` found. A file is stored only for the captain, inside the window; the save decides whether it is handed in. */
export const settle = mutation({
  internal: true,
  args: t.Object({ uploadId: t.String(), copy: copyArg, size: t.Optional(t.Number()), sha256: t.Optional(t.String()), error: t.Optional(t.String()) }),
  handler: async (ctx, { uploadId, copy, size, sha256, error }): Promise<Settled> => {
    const [upload] = await ctx.db.select().from(leagueUploads).where(eq(leagueUploads.id, uploadId));
    if (!upload || upload.status !== "pending") return upload?.status === "stored" ? { file: storedFile(upload) } : { error: error ?? "Berkas ini ditolak. Unggah ulang." };
    const { team } = await writer(ctx);
    if (upload.teamId !== team.id) fail("NOT_FOUND", "Unggahan ini tidak ditemukan.");
    const now = ctx.receivedAt;
    if (error || size === undefined || !sha256 || !copy) {
      await ctx.db.update(leagueUploads).set({ status: "rejected", error: error ?? "Tidak terbaca.", checkedAt: now }).where(eq(leagueUploads.id, uploadId));
      return { error: error ?? "Berkas ini tidak terbaca. Unggah ulang." };
    }
    const key = await keepCopy(ctx, copy);
    await ctx.db.update(leagueUploads).set({ status: "stored", key, size, sha256, checkedAt: now }).where(eq(leagueUploads.id, uploadId));
    return { file: storedFile({ ...upload, status: "stored", size, sha256, checkedAt: now }) };
  },
});
