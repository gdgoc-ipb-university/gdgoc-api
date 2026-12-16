import { and, count, eq, gt } from "drizzle-orm";
import { t } from "elysia";
import { leagueDocuments as records, leagueTeamMembers, leagueTeams } from "../../db/schema";
import { action, mutation, query, type MutationCtx } from "../../functions";
import type { JobCtx } from "../../jobs/handlers";
import { participantAccess } from "../access/permissions";
import { exactStorageKey } from "../members/photos";
import { profileName } from "./file-context";
import { myTeam } from "./manage";
import { documentsOf, storedDocuments } from "./mine";
import { membersOf, membershipOf, notifyTeam, notify } from "./teams";
import { readBack } from "./verification";
import { copyArg, keepCopy, temporaryKey } from "./objects";
import { fail, isRegistered } from "./writer";
import { documentKind, documentLimits, documentsClosed, documentsWindow, leagueDocuments } from "../../../packages/shared/src/lib/league-document";
import { fileFormats, fileProblem, formatOf, signedUrlSeconds, type FileFormat } from "../../../packages/shared/src/lib/league-submission";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { presign } from "../../../packages/shared/src/lib/s3-sign";

export async function notifyDocuments(ctx: MutationCtx, teamId: string) {
  await notifyTeam(ctx, teamId, ["leagueDocuments.current", "leagueSubmissions.current"]);
  await notify(ctx, "staff:documents", ["leagueDocuments.reviewTeams", "leagueDocuments.reviewTeam", "leagueStaff.teams", "leagueStaff.summary"]);
}

const notReady = "Unggahan berkas belum siap. Coba lagi nanti.";
const gone = "Dokumen ini tidak ditemukan.";

/** The document kind, or a refusal. */
function kindOf(key: string) {
  const kind = documentKind(key);
  if (!kind) fail("VALIDATION", "Jenis dokumen ini tidak dikenal.");
  return kind;
}

/** Why documents wait for payment (#857): the order is pay, then documents, then works. */
const payFirst = "Dokumen bisa diunggah setelah timmu terdaftar. Selesaikan pembayaran di menu Pendaftaran.";

/**
 * The captain of a registered team (#857: paid, imported as paid or marked paid by staff), inside the documents window on
 * the server's clock, and the member of their team the document is about.
 */
async function uploader(ctx: MutationCtx, memberId: string) {
  const mine = await myTeam(ctx);
  if (mine.team.captainId !== mine.user.id) fail("FORBIDDEN", "Kapten timmu yang mengunggah dokumen semua anggota.");
  const closesAt = ctx.config.leagueDocumentsClosesAt;
  const state = documentsWindow(Date.now(), ctx.config.leagueTeamsOpen, closesAt);
  if (state !== "open") fail("CLOSED", documentsClosed(state, closesAt));
  if (!(await isRegistered(ctx, mine.team))) fail("NOT_REGISTERED", payFirst);
  const [member] = await ctx.db.select().from(leagueTeamMembers).where(eq(leagueTeamMembers.id, memberId));
  if (!member || member.teamId !== mine.team.id) fail("NOT_FOUND", "Anggota ini tidak ada di timmu.");
  return { ...mine, member };
}

/** The member's stored document of one kind in this team, if any. */
async function currentOf(ctx: MutationCtx, teamId: string, ownerId: string, kind: string) {
  return (await storedDocuments(ctx, teamId)).find((row) => row.ownerId === ownerId && row.kind === kind) ?? null;
}
const locked = "Dokumen ini sudah diterima panitia, jadi tidak bisa diganti.";

/**
 * The caller's team's documents, for every member: per member and kind where it stands, the reason when the committee
 * asked for it again, and the file itself (`file`) only for the member it is about and for the captain. `early` and
 * `closesAt` are the window as this deployment has it; the page reads it on its own clock. `registered` says the team has
 * paid, which uploading needs (#857), and `accepted` is "Diterima": paid and every document accepted. Null without a
 * participant profile or a team.
 */
export const current = query({
  args: t.Object({}),
  handler: async (ctx) => {
    const access = await participantAccess(ctx);
    if (!access?.participant || !access.active) return null;
    const row = await membershipOf(ctx, access.user.id);
    const team = row && (await ctx.db.select().from(leagueTeams).where(eq(leagueTeams.id, row.teamId)))[0];
    if (!team) return null;
    const captain = team.captainId === access.user.id;
    const rows = await membersOf(ctx, team.id);
    const stored = await storedDocuments(ctx, team.id);
    const progress = await documentsOf(ctx, team.id, rows);
    const registered = await isRegistered(ctx, team);
    return {
      early: ctx.config.leagueTeamsOpen, closesAt: ctx.config.leagueDocumentsClosesAt, uploadsReady: ctx.config.leagueBucket !== null, captain, progress, registered,
      accepted: progress.complete && registered,
      members: await Promise.all(rows.map(async (item) => ({
        id: item.id, name: await profileName(ctx, item.ownerId), you: item.id === row.id, captain: item.ownerId === team.captainId,
        documents: leagueDocuments.kinds.map((kind) => {
          const document = stored.find((entry) => entry.ownerId === item.ownerId && entry.kind === kind.key);
          return {
            kind: kind.key, review: document?.review ?? null, reason: document?.review === "again" ? document.reason ?? null : null, uploadedAt: document?.checkedAt ?? null,
            file: document && (captain || item.id === row.id) ? { documentId: document.id, name: document.name, size: document.size } : null,
          };
        }),
      }))),
    };
  },
});

/** Checks the captain, the window, the member, the kind and the file's declared type and size, then records a pending upload. */
export const claim = mutation({
  internal: true,
  args: t.Object({ memberId: t.String(), kind: t.String(), name: t.String(), type: t.String(), size: t.Number() }),
  handler: async (ctx, args) => {
    const { user, team, member } = await uploader(ctx, args.memberId);
    if (!ctx.config.leagueBucket) fail("UPLOADS_OFF", notReady);
    const kind = kindOf(args.kind);
    if ((await currentOf(ctx, team.id, member.ownerId, kind.key))?.review === "accepted") fail("LOCKED", locked);
    const problem = fileProblem(kind, args.type, args.size);
    if (problem) fail("VALIDATION", problem);
    const now = Date.now();
    const [recent] = await ctx.db.select({ total: count() }).from(records)
      .where(and(eq(records.teamId, team.id), gt(records.createdAt, now - documentLimits.windowMs)));
    if (recent.total >= documentLimits.uploadsPerHour) fail("RATE_LIMITED", "Timmu terlalu sering mengunggah. Coba lagi sebentar lagi.");
    const format = formatOf(kind, args.type)!;
    const key = await temporaryKey(ctx, "incoming");
    const name = Array.from(args.name).filter((ch) => ch.charCodeAt(0) >= 32).join("").trim().slice(0, 200) || `${kind.key}.${fileFormats[format].extension}`;
    const [{ documentId }] = await ctx.db.insert(records).values({
      teamId: team.id, season: leagueSeason, ownerId: member.ownerId, kind: kind.key, format, key, name, type: args.type, size: args.size, status: "pending", createdBy: user.id, createdAt: now,
    }).returning({ documentId: records.id });
    return { documentId, key };
  },
});

/**
 * Gives the captain an address to upload one member's document to, for five minutes. The signature covers the content
 * type and the exact size the server accepted. `confirm` must follow the upload.
 */
export const request = action({
  args: t.Object({ memberId: t.String(), kind: t.String(), name: t.String(), type: t.String(), size: t.Number() }),
  handler: async (ctx, args): Promise<{ documentId: string; url: string }> => {
    const { documentId, key } = await ctx.runMutation(claim, args);
    const config = ctx.config.leagueBucket;
    if (!config) fail("UPLOADS_OFF", notReady);
    const url = await presign(config, { method: "PUT", key, expiresIn: signedUrlSeconds, now: Date.now(), headers: { "content-type": args.type, "content-length": String(args.size) } });
    return { documentId, url };
  },
});

/** A pending upload of the caller's team, for its captain: where the object is and what it must be. */
export const pending = query({
  internal: true,
  args: t.Object({ documentId: t.String() }),
  handler: async (ctx, { documentId }) => {
    const { user, team } = await myTeam(ctx);
    const [document] = await ctx.db.select().from(records).where(eq(records.id, documentId));
    if (!document || document.teamId !== team.id || team.captainId !== user.id) fail("NOT_FOUND", gone);
    return { key: document.key, kind: document.kind, format: document.format as FileFormat, size: document.size, status: document.status };
  },
});

/**
 * After the browser has uploaded: reads the object back and accepts it only if its size is the one declared and its
 * first bytes are those of its format. An accepted file becomes the member's document of that kind, waiting for the
 * committee, and the file it replaces is deleted; a refused one says why and nothing changes.
 */
export const confirm = action({
  args: t.Object({ documentId: t.String() }),
  handler: async (ctx, { documentId }): Promise<{ error?: string }> => {
    const upload = await ctx.runQuery(pending, { documentId });
    if (upload.status !== "pending") return upload.status === "rejected" ? { error: "Berkas ini ditolak. Unggah ulang." } : {};
    const config = ctx.config.leagueBucket;
    if (!config) fail("UPLOADS_OFF", notReady);
    return ctx.runMutation(settle, { documentId, ...(await readBack(ctx, config, kindOf(upload.kind), upload)) });
  },
});

/** Records what `confirm` found. A stored file takes the place of the member's document of that kind, by the captain, inside the window. */
export const settle = mutation({
  internal: true,
  args: t.Object({ documentId: t.String(), copy: copyArg, size: t.Optional(t.Number()), sha256: t.Optional(t.String()), error: t.Optional(t.String()) }),
  handler: async (ctx, { documentId, copy, size, sha256, error }): Promise<{ error?: string }> => {
    const [document] = await ctx.db.select().from(records).where(eq(records.id, documentId));
    if (!document || document.status !== "pending") return document?.status === "rejected" || !document ? { error: error ?? "Berkas ini ditolak. Unggah ulang." } : {};
    const now = Date.now();
    if (error || size === undefined || !sha256 || !copy) {
      await ctx.db.update(records).set({ status: "rejected", error: error ?? "Tidak terbaca.", checkedAt: now }).where(eq(records.id, documentId));
      return { error: error ?? "Berkas ini tidak terbaca. Unggah ulang." };
    }
    const member = await membershipOf(ctx, document.ownerId);
    if (!member) fail("NOT_FOUND", "Anggota ini tidak ada di timmu.");
    const { team } = await uploader(ctx, member.id);
    if (document.teamId !== team.id) fail("NOT_FOUND", gone);
    const old = await currentOf(ctx, team.id, document.ownerId, document.kind);
    if (old?.review === "accepted") fail("LOCKED", locked);
    if (old) {
      await ctx.db.update(records).set({ status: "replaced", review: null }).where(eq(records.id, old.id));
      await ctx.scheduler.runAfter(0, "leagueDocuments.purge", { keys: [old.key] });
    }
    const key = await keepCopy(ctx, copy);
    await ctx.db.update(records).set({ status: "stored", key, size, sha256, checkedAt: now, review: "waiting" }).where(eq(records.id, documentId));
    await notifyDocuments(ctx, team.id);
    return {};
  },
});

/**
 * The captain deletes a member's stored document before the committee has accepted it, inside the window (#827): it goes
 * back to "Belum diunggah" and its file is deleted. As with replacing one, an accepted document is locked; the team asks
 * the committee, who can ask for it again. The row is marked `replaced`, which `storedDocuments` leaves out, so nothing
 * else reads it. Called again on a document that is already gone, it does nothing.
 */
export const remove = mutation({
  args: t.Object({ documentId: t.String() }),
  handler: async (ctx, { documentId }): Promise<void> => {
    const [document] = await ctx.db.select().from(records).where(eq(records.id, documentId));
    if (!document) fail("NOT_FOUND", gone);
    const member = await membershipOf(ctx, document.ownerId);
    if (!member) fail("NOT_FOUND", gone);
    const { team } = await uploader(ctx, member.id);
    if (document.teamId !== team.id) fail("NOT_FOUND", gone);
    if (document.status !== "stored") return;
    if (document.review === "accepted") fail("LOCKED", locked);
    await ctx.db.update(records).set({ status: "replaced", review: null }).where(eq(records.id, document.id));
    await ctx.scheduler.runAfter(0, "leagueDocuments.purge", { keys: [document.key] });
    await notifyDocuments(ctx, team.id);
  },
});


// pg-boss retries transient failures. DELETE is safe to repeat if an earlier key already went away.
export async function purgeDocuments({ config, signal }: JobCtx, data: Record<string, unknown>) {
  const bucket = config.leagueBucket;
  if (!Array.isArray(data.keys)) throw new Error("Missing league object keys");
  for (const key of data.keys) {
    if (typeof key !== "string" || !exactStorageKey(key)) throw new Error("Invalid league object key");
    if (!bucket) throw new Error("LEAGUE_SUBMISSIONS_BUCKET is not configured for the league purge");
    const url = await presign(bucket, { method: "DELETE", key, expiresIn: 60, now: Date.now() });
    const response = await fetch(url, { method: "DELETE", signal });
    if (!response.ok && response.status !== 404) throw new Error(`R2 answered ${response.status} deleting a document`);
  }
}
