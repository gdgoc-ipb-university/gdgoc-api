import { and, count, eq, gt } from "drizzle-orm";
import { t } from "elysia";
import { leagueUploads } from "../../db/schema/league";
import { action, mutation, query, type ActionCtx } from "../../functions";
import { copyArg, keepCopy, putPrivate, reserveCopy, temporaryKey } from "./objects";
import { myTeam } from "./manage";
import { fail, requireSubmissionWindow, writer } from "./writer";
import {
  fileFormats, fileProblem, formatOf, imageProblem, matchesFormat, signedUrlSeconds, submissionLimits, workField, type FileField, type FileFormat,
} from "../../../packages/shared/src/lib/league-submission";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { imageFacts } from "../../../packages/shared/src/lib/profile-photo";
import { presign, sha256Hex, type BucketConfig } from "../../../packages/shared/src/lib/s3-sign";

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

/** Checks the captain, the window, the field and the file's declared type and size, then records a pending upload. */
export const claim = mutation({
  internal: true,
  args: t.Object({ field: t.String(), name: t.String(), type: t.String(), size: t.Number() }),
  handler: async (ctx, args) => {
    const { user, team } = await writer(ctx);
    if (!ctx.config.leagueBucket) fail("UPLOADS_OFF", notReady);
    const field = fileField(team.track, args.field);
    const problem = fileProblem(field, args.type, args.size);
    if (problem) fail("VALIDATION", problem);
    const now = Date.now();
    const [recent] = await ctx.db.select({ total: count() }).from(leagueUploads)
      .where(and(eq(leagueUploads.teamId, team.id), gt(leagueUploads.createdAt, now - submissionLimits.windowMs)));
    if (recent.total >= submissionLimits.uploadsPerHour) fail("RATE_LIMITED", "Timmu terlalu sering mengunggah. Coba lagi sebentar lagi.");
    const format = formatOf(field, args.type)!;
    const key = await temporaryKey(ctx, "incoming");
    const name = Array.from(args.name).filter((ch) => ch.charCodeAt(0) >= 32).join("").trim().slice(0, 200) || `${field.key}.${fileFormats[format].extension}`;
    const [{ uploadId }] = await ctx.db.insert(leagueUploads).values({ teamId: team.id, season: leagueSeason, field: field.key, format, key, name, type: args.type, size: args.size, status: "pending", createdBy: user.id, createdAt: now }).returning({ uploadId: leagueUploads.id });
    return { uploadId, key };
  },
});

/**
 * Gives the captain an address to upload one file to, for five minutes. The signature covers the content type and the
 * exact size the server accepted, so the bucket refuses anything else. `confirm` must follow the upload.
 */
export const request = action({
  args: t.Object({ field: t.String(), name: t.String(), type: t.String(), size: t.Number() }),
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

/**
 * Reads an uploaded object back once and checks it against what was declared: its size, its first bytes for its
 * format, and a picture's pixel size where the field asks one. Returns the size and SHA-256 the server saw, or why the
 * file is refused. The registration documents (leagueDocuments.ts) pass through here too.
 */
export async function readBack(ctx: ActionCtx, config: BucketConfig, field: FileField, upload: { key: string; format: FileFormat; size: number }) {
  let response: Response;
  try { response = await fetch(await presign(config, { method: "GET", key: upload.key, expiresIn: 60, now: Date.now() })); } catch { fail("RETRY", "Penyimpanan berkas tidak menjawab. Coba lagi."); }
  if (response.status === 404) fail("RETRY", "Berkasmu belum sampai. Unggah ulang.");
  if (!response.ok) fail("RETRY", `Penyimpanan berkas menjawab ${response.status}. Coba lagi.`);
  const tooLarge = `${field.label} melebihi batas ukurannya.`;
  if (Number(response.headers.get("content-length") ?? 0) > field.maxBytes) { await response.body?.cancel(); return { error: tooLarge }; }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > field.maxBytes) return { error: tooLarge };
  if (bytes.length !== upload.size) return { error: "Berkas yang sampai tidak utuh. Unggah ulang." };
  if (!matchesFormat(upload.format, bytes)) return { error: `Isi berkas ini bukan ${fileFormats[upload.format].label}. Simpan ulang dalam format itu, lalu unggah lagi.` };
  const picture = imageProblem(field, field.image ? imageFacts(bytes) : null);
  if (picture) return { error: picture };
  // Never copy from the writable key after validation: the browser can still replace it.
  const copy = await ctx.runMutation(reserveCopy, {});
  await putPrivate(config, copy.key, bytes, fileFormats[upload.format].type);
  return { size: bytes.length, sha256: await sha256Hex(bytes), copy };
}

/**
 * After the browser has uploaded: reads the object back (`readBack`), and accepts it only if its size is the one
 * declared, its first bytes are those of its format, and a poster has the pixel size the guidebooks ask. The SHA-256 is
 * the server's own. An accepted file comes back as the form shows it (`file`); a refused one says why.
 */
export const confirm = action({
  args: t.Object({ uploadId: t.String() }),
  handler: async (ctx, { uploadId }): Promise<Settled> => {
    const upload = await ctx.runQuery(pending, { uploadId });
    if (upload.status !== "pending") return upload.file ? { file: upload.file } : { error: "Berkas ini ditolak. Unggah ulang." };
    requireSubmissionWindow(ctx);
    const config = ctx.config.leagueBucket;
    if (!config) fail("UPLOADS_OFF", notReady);
    return ctx.runMutation(settle, { uploadId, ...(await readBack(ctx, config, fileField(upload.track, upload.field), upload)) });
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
    const now = Date.now();
    if (error || size === undefined || !sha256 || !copy) {
      await ctx.db.update(leagueUploads).set({ status: "rejected", error: error ?? "Tidak terbaca.", checkedAt: now }).where(eq(leagueUploads.id, uploadId));
      return { error: error ?? "Berkas ini tidak terbaca. Unggah ulang." };
    }
    const key = await keepCopy(ctx, copy);
    await ctx.db.update(leagueUploads).set({ status: "stored", key, size, sha256, checkedAt: now }).where(eq(leagueUploads.id, uploadId));
    return { file: storedFile({ ...upload, status: "stored", size, sha256, checkedAt: now }) };
  },
});
