import { and, eq } from "drizzle-orm";
import { t } from "elysia";
import { inviteCodePattern } from "../../../packages/shared/src/lib/league-team";
import { teamLocked } from "../../../packages/shared/src/lib/league-withdrawal";
import { leagueParticipants, leagueTeamMembers, leagueTeams } from "../../db/schema/league";
import { ApiError, mutation, type MutationCtx, type QueryCtx } from "../../functions";
import { requireParticipant } from "../access/permissions";
import { profileName } from "./file-context";
import { removeRow } from "./membership";
import { lockOf, paidAttempt, type Team } from "./mine";
import { membersOf, membershipOf, notifyTeam, teamName, trackArg, uniqueCode } from "./teams";

type Member = typeof leagueTeamMembers.$inferSelect;

export async function myTeam(ctx: QueryCtx) {
  const access = await requireParticipant(ctx);
  const row = await membershipOf(ctx, access.user.id);
  const team = row && (await ctx.db.select().from(leagueTeams).where(eq(leagueTeams.id, row.teamId)))[0];
  if (!row || !team) throw new ApiError("NOT_IN_TEAM", "Kamu belum punya tim Tech League.", 409);
  return { ...access, row, team };
}

async function captainTeam(ctx: MutationCtx) {
  const mine = await myTeam(ctx);
  if (mine.team.captainId !== mine.user.id) throw new ApiError("FORBIDDEN", "Hanya kapten tim yang bisa melakukan ini.", 403);
  return mine;
}

async function teammate(ctx: MutationCtx, team: Team, self: Member, id: string) {
  const [row] = await ctx.db.select().from(leagueTeamMembers).where(eq(leagueTeamMembers.id, id));
  if (!row || row.teamId !== team.id) throw new ApiError("NOT_FOUND", "Anggota ini tidak ada di timmu.", 404);
  if (row.id === self.id) throw new ApiError("VALIDATION", "Pilih anggota lain.");
  return row;
}

export async function isLocked(ctx: QueryCtx, team: Team, now = Date.now()) {
  return teamLocked({ registration: team.registration, lock: lockOf(team), paid: await paidAttempt(ctx, team.id) }, now);
}

async function edit(ctx: MutationCtx, team: Team, fields: Partial<Pick<Team, "captainId" | "inviteToken" | "track" | "name">>) {
  await ctx.db.update(leagueTeams).set({ ...fields, updatedAt: Date.now() }).where(eq(leagueTeams.id, team.id));
  await notifyTeam(ctx, team.id);
  return null;
}

export const leave = mutation({
  args: t.Object({}),
  handler: async (ctx) => {
    const { row, team } = await myTeam(ctx);
    if (await isLocked(ctx, team)) throw new ApiError("LOCKED", "Timmu sudah terdaftar, jadi anggota keluar lewat pengunduran diri yang dikonfirmasi panitia. Buka Status Tim, bagian Tim.", 409);
    await removeRow(ctx, team, row);
    await notifyTeam(ctx, team.id);
    return null;
  },
});

export const handOver = mutation({
  args: t.Object({ memberId: t.String() }),
  handler: async (ctx, { memberId }) => {
    const { row, team } = await captainTeam(ctx);
    const next = await teammate(ctx, team, row, memberId);
    return edit(ctx, team, { captainId: next.ownerId });
  },
});

/** Also used by a committee-approved removal. Replace the invite so the old link cannot undo the removal. */
export async function removeByCaptain(ctx: MutationCtx, team: Team, removed: Member, captainId: string) {
  await removeRow(ctx, team, removed);
  await edit(ctx, team, { inviteToken: await uniqueCode(ctx, "inviteToken") });
  const removal = { teamName: team.name, captainName: await profileName(ctx, captainId), at: Date.now() };
  await ctx.db.update(leagueParticipants).set({ removal })
    .where(and(eq(leagueParticipants.ownerId, removed.ownerId), eq(leagueParticipants.season, team.season)));
}

export const removeMember = mutation({
  args: t.Object({ memberId: t.String() }),
  handler: async (ctx, { memberId }) => {
    const { user, row, team } = await captainTeam(ctx);
    if (await isLocked(ctx, team)) throw new ApiError("LOCKED", "Timmu sudah terdaftar, jadi pengeluaran anggota perlu surat pernyataan yang dikonfirmasi panitia. Ajukan lewat Keluarkan di bagian Tim.", 409);
    await removeByCaptain(ctx, team, await teammate(ctx, team, row, memberId), user.id);
    return null;
  },
});

export const rotateInvite = mutation({
  args: t.Object({}),
  handler: async (ctx) => {
    const { team } = await captainTeam(ctx);
    const inviteToken = await uniqueCode(ctx, "inviteToken");
    await edit(ctx, team, { inviteToken });
    return inviteToken;
  },
});

/** The one-time conversion of old 22-character links. A captain's own replacement always wins. */
export const assignInviteCodes = mutation({
  internal: true,
  args: t.Object({}),
  handler: async (ctx) => {
    const teams = await ctx.db.select({ id: leagueTeams.id, token: leagueTeams.inviteToken }).from(leagueTeams);
    let assigned = 0;
    for (const team of teams) {
      if (inviteCodePattern.test(team.token)) continue;
      await ctx.db.update(leagueTeams).set({ inviteToken: await uniqueCode(ctx, "inviteToken") }).where(eq(leagueTeams.id, team.id));
      await notifyTeam(ctx, team.id);
      assigned++;
    }
    return { assigned, unchanged: teams.length - assigned };
  },
});

export const rename = mutation({
  args: t.Object({ name: t.String() }),
  handler: async (ctx, args) => {
    const { team } = await captainTeam(ctx);
    return edit(ctx, team, { name: await teamName(ctx, args.name, team.id) });
  },
});

export const changeTrack = mutation({
  args: t.Object({ track: trackArg }),
  handler: async (ctx, { track }) => {
    const { team } = await captainTeam(ctx);
    if (team.handoff && !team.handoff.error) throw new ApiError("LOCKED", "Kategori tidak bisa diganti selama berkas diperiksa.", 409);
    if (team.submittedAt) throw new ApiError("LOCKED", "Kategori tidak bisa diganti setelah timmu mengumpulkan karya.", 409);
    if (team.track === track) return null;
    await edit(ctx, team, { track });
    for (const { ownerId } of await membersOf(ctx, team.id)) await ctx.scheduler.runAfter(0, "discordRoles.syncOwner", { ownerId });
    return null;
  },
});
