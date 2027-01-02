import { and, count, eq, gt } from "drizzle-orm";
import { t } from "elysia";
import { leagueTeams, leagueTeamMembers, leagueWithdrawalKinds, leagueWithdrawals as records } from "../../db/schema";
import { mutation, query, action, type MutationCtx, type QueryCtx } from "../../functions";
import { literals } from "../../literals";
import { participantAccess } from "../access/permissions";
import { profileName } from "./file-context";
import { isLocked, myTeam } from "./manage";
import { notifyTeam, notify, membershipOf } from "./teams";
import { readBack } from "./verification";
import { copyArg, keepCopy, temporaryKey } from "./objects";
import { fail } from "./writer";
import { fileProblem, signedUrlSeconds } from "../../../packages/shared/src/lib/league-submission";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { maxRefusalLength, withdrawalLimits, withdrawalStatement, type WithdrawalKind } from "../../../packages/shared/src/lib/league-withdrawal";
import { presign } from "../../../packages/shared/src/lib/s3-sign";

const leagueWithdrawalKind = literals(leagueWithdrawalKinds);
export async function notifyWithdrawals(ctx: MutationCtx, teamId: string) {
  await notifyTeam(ctx, teamId, ["leagueWithdrawals.current", "leagueDocuments.current", "leagueSubmissions.current"]);
  await notify(ctx, "staff:withdrawals", ["leagueWithdrawals.staffList", "leagueStaff.teams", "leagueStaff.summary"]);
  await notify(ctx, "staff:documents", ["leagueDocuments.reviewTeams", "leagueDocuments.reviewTeam"]);
}

const notReady = "Unggahan berkas belum siap. Coba lagi nanti.";
export const gone = "Pengajuan ini tidak ditemukan.";

type Ctx = QueryCtx | MutationCtx;
export const requestsOf = ({ db }: Ctx, teamId: string) => db.select().from(records).where(eq(records.teamId, teamId))
  .orderBy(records.createdAt, records.creationTime);
/** Whom a request takes out of the team: the member who asks to leave, or the member the captain asks to remove. */
export const leaverOf = (row: typeof records.$inferSelect) => row.kind === "removal" ? row.targetId : row.kind === "member" ? row.ownerId : undefined;
/** The request of this kind that still waits for staff: the team's one, or the one about this member. */
const waitingOf = (rows: typeof records.$inferSelect[], kind: WithdrawalKind, ownerId: string) => rows.find((row) => row.state === "waiting" && row.kind === kind && (kind === "team" || leaverOf(row) === ownerId)) ?? null;

/**
 * Who may ask: a member of a locked team that has not withdrawn. Leaving is for a member who is not the captain, since
 * a team keeps a captain; withdrawing the team, and removing another member (`targetId`, #672), are the captain's. One
 * waiting request of each at a time, and one about each member: none to remove a member who already asked to leave.
 */
async function asker(ctx: MutationCtx, kind: WithdrawalKind, targetId?: string) {
  const mine = await myTeam(ctx);
  const captain = mine.team.captainId === mine.user.id;
  if (mine.team.withdrawnAt) fail("WITHDRAWN", "Timmu sudah mengundurkan diri.");
  if (!(await isLocked(ctx, mine.team))) fail("NOT_LOCKED", kind === "removal" ? "Timmu belum terdaftar, jadi kapten bisa langsung mengeluarkan anggota di bagian Tim." : "Timmu belum terdaftar, jadi belum perlu surat pernyataan. Pakai Keluar dari tim di bagian Tim.");
  if (kind === "member" && captain) fail("CAPTAIN", "Serahkan peran kapten ke anggota lain dulu, lalu ajukan pengunduran dirimu.");
  if (kind === "team" && !captain) fail("FORBIDDEN", "Kapten timmu yang mengajukan pengunduran diri tim.");
  if (kind === "removal" && !captain) fail("FORBIDDEN", "Hanya kapten tim yang bisa mengajukan pengeluaran anggota.");
  const rows = await requestsOf(ctx, mine.team.id);
  if (kind === "removal") {
    const target = targetId && targetId !== mine.user.id ? await membershipOf(ctx, targetId) : null;
    if (!target || target.teamId !== mine.team.id) fail("NOT_FOUND", "Anggota ini tidak ada di timmu.");
    if (waitingOf(rows, "removal", target.ownerId)) fail("OPEN", "Pengeluaran anggota ini sudah diajukan dan menunggu konfirmasi panitia.");
    if (waitingOf(rows, "member", target.ownerId)) fail("OPEN", "Anggota ini sudah mengajukan pengunduran dirinya sendiri dan menunggu konfirmasi panitia.");
  } else if (waitingOf(rows, kind, mine.user.id)) fail("OPEN", "Pengunduran diri ini sudah diajukan dan menunggu konfirmasi panitia.");
  return mine;
}

/**
 * The caller's team's withdrawals, for every member: whether the team is locked and whether it has withdrawn, the
 * caller's own request to leave, and the team's request, each as it last stood (waiting, or refused with the reason).
 * `removals` are the captain's requests to remove a member (#672), the latest about each member: all of them, with the
 * captain's reason, for the captain; for anyone else only a waiting one about themselves, without the reason. The
 * statement's file shows only to the one who asked. Null without a participant profile or a team.
 */
export const current = query({
  args: t.Object({}),
  handler: async (ctx) => {
    const access = await participantAccess(ctx);
    if (!access?.participant || !access.active) return null;
    const member = await membershipOf(ctx, access.user.id);
    const team = member && (await ctx.db.select().from(leagueTeams).where(eq(leagueTeams.id, member.teamId)))[0];
    if (!team) return null;
    const rows = (await requestsOf(ctx, team.id)).filter((row) => row.state === "waiting" || row.state === "refused")
      .sort((a, b) => b.createdAt - a.createdAt || b.creationTime - a.creationTime || Number(b.state === "waiting") - Number(a.state === "waiting"));
    const view = async (row: typeof records.$inferSelect | undefined) => row ? {
      id: row.id, state: row.state as "waiting" | "refused", reason: row.reason ?? null, askedAt: row.checkedAt ?? row.createdAt, decidedAt: row.decidedAt ?? null,
      by: await profileName(ctx, row.ownerId), own: row.ownerId === access.user.id, file: row.ownerId === access.user.id ? { name: row.name, size: row.size } : null,
    } : null;
    const captain = team.captainId === access.user.id;
    const removals = rows.filter((row) => row.kind === "removal" && row.targetId && (captain || (row.targetId === access.user.id && row.state === "waiting")))
      .filter((row, index, all) => all.findIndex((other) => other.targetId === row.targetId) === index);
    return {
      locked: await isLocked(ctx, team), uploadsReady: ctx.config.leagueBucket !== null, captain, withdrawnAt: team.withdrawnAt ?? null,
      member: await view(rows.find((row) => row.kind === "member" && row.ownerId === access.user.id)),
      team: await view(rows.find((row) => row.kind === "team")),
      removals: await Promise.all(removals.map(async (row) => {
        const still = await membershipOf(ctx, row.targetId!);
        return { ...(await view(row))!, member: await profileName(ctx, row.targetId!), memberId: still?.teamId === team.id ? still.id : null, captainReason: captain ? row.captainReason ?? null : null };
      })),
    };
  },
});

/** What a removal asks with (#672): the member's row and the captain's reason. */
const removalArgs = { memberId: t.Optional(t.String()), reason: t.Optional(t.String()) };

/**
 * Checks who asks, the team and the statement's declared type and size, and for a removal the member and the reason,
 * then records a pending upload.
 */
export const claim = mutation({
  internal: true,
  args: t.Object({ kind: leagueWithdrawalKind, name: t.String(), type: t.String(), size: t.Number(), ...removalArgs }),
  handler: async (ctx, args) => {
    const target = args.kind === "removal" && args.memberId
      ? (await ctx.db.select().from(leagueTeamMembers).where(eq(leagueTeamMembers.id, args.memberId)))[0] : null;
    const { user, team } = await asker(ctx, args.kind, target?.ownerId);
    const captainReason = args.kind === "removal" ? (args.reason ?? "").trim().replace(/\s+/g, " ") : undefined;
    if (args.kind === "removal" && !captainReason) fail("VALIDATION", "Tulis alasan mengeluarkan anggota ini.");
    if (captainReason && captainReason.length > maxRefusalLength) fail("VALIDATION", `Alasan maksimal ${maxRefusalLength} karakter.`);
    if (!ctx.config.leagueBucket) fail("UPLOADS_OFF", notReady);
    const problem = fileProblem(withdrawalStatement, args.type, args.size);
    if (problem) fail("VALIDATION", problem);
    const now = Date.now();
    const [recent] = await ctx.db.select({ total: count() }).from(records)
      .where(and(eq(records.teamId, team.id), gt(records.createdAt, now - withdrawalLimits.windowMs)));
    if (recent.total >= withdrawalLimits.uploadsPerHour) fail("RATE_LIMITED", "Timmu terlalu sering mengunggah. Coba lagi sebentar lagi.");
    const key = await temporaryKey(ctx, "incoming");
    const name = Array.from(args.name).filter((ch) => ch.charCodeAt(0) >= 32).join("").trim().slice(0, 200) || "pernyataan.pdf";
    const [{ withdrawalId }] = await ctx.db.insert(records).values({
      teamId: team.id, season: leagueSeason, ownerId: user.id, kind: args.kind, key, name, size: args.size, state: "pending", createdAt: now, ...(target && { targetId: target.ownerId, captainReason }),
    }).returning({ withdrawalId: records.id });
    return { withdrawalId, key };
  },
});

/**
 * Gives the one who asks an address to upload the signed statement to, for five minutes. The signature covers the
 * content type and the exact size the server accepted. `confirm` must follow the upload; the request exists only then.
 */
export const request = action({
  args: t.Object({ kind: leagueWithdrawalKind, name: t.String(), type: t.String(), size: t.Number(), ...removalArgs }),
  handler: async (ctx, args): Promise<{ withdrawalId: string; url: string }> => {
    const { withdrawalId, key } = await ctx.runMutation(claim, args);
    const config = ctx.config.leagueBucket;
    if (!config) fail("UPLOADS_OFF", notReady);
    const url = await presign(config, { method: "PUT", key, expiresIn: signedUrlSeconds, now: Date.now(), headers: { "content-type": args.type, "content-length": String(args.size) } });
    return { withdrawalId, url };
  },
});

/** A pending statement, for the one who is uploading it. */
export const pending = query({
  internal: true,
  args: t.Object({ withdrawalId: t.String() }),
  handler: async (ctx, { withdrawalId }) => {
    const { user } = await myTeam(ctx);
    const [row] = await ctx.db.select().from(records).where(eq(records.id, withdrawalId));
    if (!row || row.ownerId !== user.id) fail("NOT_FOUND", gone);
    return { key: row.key, size: row.size, state: row.state, format: "pdf" as const };
  },
});

/**
 * After the browser has uploaded: reads the statement back and accepts it only if its size is the one declared and its
 * first bytes are a PDF's. An accepted statement makes the request, which then waits for staff.
 */
export const confirm = action({
  args: t.Object({ withdrawalId: t.String() }),
  handler: async (ctx, { withdrawalId }): Promise<{ error?: string }> => {
    const upload = await ctx.runQuery(pending, { withdrawalId });
    if (upload.state !== "pending") return upload.state === "rejected" ? { error: "Berkas ini ditolak. Unggah ulang." } : {};
    const config = ctx.config.leagueBucket;
    if (!config) fail("UPLOADS_OFF", notReady);
    return ctx.runMutation(settle, { withdrawalId, ...(await readBack(ctx, config, withdrawalStatement, upload)) });
  },
});

/** Records what `confirm` found. A stored statement becomes a waiting request, if the one who asked still may. */
export const settle = mutation({
  internal: true,
  args: t.Object({ withdrawalId: t.String(), copy: copyArg, size: t.Optional(t.Number()), sha256: t.Optional(t.String()), error: t.Optional(t.String()) }),
  handler: async (ctx, { withdrawalId, copy, size, sha256, error }): Promise<{ error?: string }> => {
    const [row] = await ctx.db.select().from(records).where(eq(records.id, withdrawalId));
    if (!row || row.state !== "pending") return row?.state === "rejected" || !row ? { error: error ?? "Berkas ini ditolak. Unggah ulang." } : {};
    const now = Date.now();
    if (error || size === undefined || !sha256 || !copy) {
      await ctx.db.update(records).set({ state: "rejected", error: error ?? "Tidak terbaca.", checkedAt: now }).where(eq(records.id, withdrawalId));
      return { error: error ?? "Berkas ini tidak terbaca. Unggah ulang." };
    }
    const { user, team } = await asker(ctx, row.kind, row.targetId ?? undefined);
    if (row.ownerId !== user.id || row.teamId !== team.id) fail("NOT_FOUND", gone);
    const key = await keepCopy(ctx, copy);
    await ctx.db.update(records).set({ state: "waiting", key, size, sha256, checkedAt: now }).where(eq(records.id, withdrawalId));
    await notifyWithdrawals(ctx, row.teamId);
    return {};
  },
});

/** Takes a waiting request back, by the one who asked. The statement is deleted from the bucket. */
export const cancel = mutation({
  args: t.Object({ withdrawalId: t.String() }),
  handler: async (ctx, { withdrawalId }) => {
    const access = await participantAccess(ctx);
    const [row] = await ctx.db.select().from(records).where(eq(records.id, withdrawalId));
    if (!access?.active || !row || row.ownerId !== access.user.id) fail("NOT_FOUND", gone);
    if (row.state === "cancelled") return;
    if (row.state !== "waiting") fail("DECIDED", "Panitia sudah memutuskan pengajuan ini.");
    await ctx.db.update(records).set({ state: "cancelled", decidedAt: Date.now() }).where(eq(records.id, withdrawalId));
    await ctx.scheduler.runAfter(0, "leagueDocuments.purge", { keys: [row.key] });
    await notifyWithdrawals(ctx, row.teamId);
  },
});
