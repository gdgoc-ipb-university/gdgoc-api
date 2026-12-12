import { and, eq, inArray } from "drizzle-orm";
import { t } from "elysia";
import { leagueTeams, leagueParticipants, leagueWithdrawals as records, leaguePaymentLog } from "../../db/schema";
import { mutation, query, type QueryCtx } from "../../functions";
import { requirePermission } from "../access/permissions";
import { logAccess } from "../access/access-log";
import { profileName } from "./file-context";
import { removeByCaptain } from "./manage";
import { removeRow } from "./membership";
import { membersOf, membershipOf } from "./teams";
import { summarizeTeam } from "./payment-summary";
import { isRegistered, fail } from "./writer";
import { requestsOf, leaverOf, gone, notifyWithdrawals } from "./withdrawals";
import { leagueSeason, trackName } from "../../../packages/shared/src/lib/league-team";
import { withdrawalFilters, type WithdrawalFilter } from "../../../packages/shared/src/lib/league-staff";
import { matchesSearch } from "../../../packages/shared/src/lib/list-params";
import { pageSlice } from "../../../packages/shared/src/lib/member-table";
import { leagueWithdrawals, maxRefusalLength } from "../../../packages/shared/src/lib/league-withdrawal";

export async function withdrawalLabel(ctx: QueryCtx, row: typeof records.$inferSelect, team: typeof leagueTeams.$inferSelect) {
  if (row.kind === "removal") return `Pengeluaran anggota · ${await profileName(ctx, row.targetId ?? "")} oleh kapten ${await profileName(ctx, row.ownerId)}, tim “${team.name}”`;
  return `Pengunduran diri ${leagueWithdrawals[row.kind].who} · ${await profileName(ctx, row.ownerId)}, tim “${team.name}”`;
}
// ——— Staff (#589) ———

/** The season's participants' names, as `profileName` reads one at a time, for a search over every request. */
async function participantNames(ctx: QueryCtx) {
  const names = new Map<string, string>();
  const rows = await ctx.db.select().from(leagueParticipants).where(eq(leagueParticipants.season, leagueSeason));
  for (const row of rows) names.set(row.ownerId, row.fullName);
  return names;
}

/**
 * One page of the season's withdrawal requests for staff, on the Tech League staff page (#787): in `state` ("all" for
 * every state), whose team name or code, or the name of who asked or whom a captain asks to remove, holds `search`. The
 * waiting ones first, the oldest at the top, then the decided ones, the latest first. Each says what it is, who asked,
 * their team and whether it has paid, and who decided. Requests still uploading or taken back are left out. `counts`
 * gives each state's number after the search; `requests` and `waiting` count the season's requests without it.
 *
 * The three states and the season's teams are four index ranges, plus the participants' names while searching; who
 * asked, who decided and each team's size and payment are read only for the page's rows.
 */
export const staffList = query({
  args: t.Object({ search: t.String(), state: t.Union(withdrawalFilters.map((value) => t.Literal(value))), page: t.Number(), pageSize: t.Number() }),
  handler: async (ctx, { search, state, page, pageSize }) => {
    await requirePermission(ctx, "league.withdrawals.review");
    const term = search.slice(0, 80);
    const [teams, byState] = await Promise.all([
      ctx.db.select().from(leagueTeams).where(eq(leagueTeams.season, leagueSeason)),
      ctx.db.select().from(records).where(and(eq(records.season, leagueSeason), inArray(records.state, ["waiting", "confirmed", "refused"])))
        .orderBy(records.createdAt, records.creationTime),
    ]);
    const teamOf = new Map(teams.map((team) => [team.id, team]));
    const requests = byState.filter((row) => teamOf.has(row.teamId));
    const names = term ? await participantNames(ctx) : new Map<string, string>();
    const found = requests.filter((row) => {
      const team = teamOf.get(row.teamId)!;
      return matchesSearch(term, team.name, team.code, names.get(row.ownerId), row.targetId ? names.get(row.targetId) : undefined);
    });
    const askedAt = (row: typeof records.$inferSelect) => row.checkedAt ?? row.createdAt;
    const matching = found.filter((row) => state === "all" || row.state === state)
      .sort((a, b) => Number(b.state === "waiting") - Number(a.state === "waiting") || (a.state === "waiting" ? askedAt(a) - askedAt(b) : (b.decidedAt ?? 0) - (a.decidedAt ?? 0)));
    const slice = pageSlice(matching.length, page, pageSize);
    const rows = await Promise.all(matching.slice(slice.start, slice.end).map(async (row) => {
      const team = teamOf.get(row.teamId)!;
      return {
        id: row.id, kind: row.kind, state: row.state as Exclude<WithdrawalFilter, "all">, reason: row.reason ?? null, askedAt: askedAt(row), name: row.name, size: row.size, member: await profileName(ctx, row.ownerId),
        // A captain's request to remove a member (#672): that member, and the captain's reason.
        target: row.targetId ? await profileName(ctx, row.targetId) : null, captainReason: row.captainReason ?? null,
        team: { name: team.name, code: team.code, trackName: trackName(team.track), paid: await isRegistered(ctx, team), members: (await membersOf(ctx, team.id)).length },
        decidedAt: row.decidedAt ?? null, decidedBy: row.decidedBy ? await profileName(ctx, row.decidedBy) : null,
      };
    }));
    const count = (key: WithdrawalFilter) => key === "all" ? found.length : found.filter((row) => row.state === key).length;
    return {
      rows, counts: Object.fromEntries(withdrawalFilters.map((key) => [key, count(key)])) as Record<WithdrawalFilter, number>,
      requests: requests.length, waiting: requests.filter((row) => row.state === "waiting").length,
      total: matching.length, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount,
    };
  },
});

/**
 * Staff's decision on a waiting request: "Konfirmasi", or "Tolak" with a reason the one who asked reads. Confirming a
 * member's request takes them out of the team as leaving does, so their registration documents are deleted and leave
 * the count (league.removeRow). Confirming a captain's request to remove a member takes that member out as the
 * captain's own "Keluarkan" does (league.removeByCaptain, #672), if they are still in the team and the one who asked is
 * still its captain. Either closes any other waiting request about the same member. Confirming a team's marks it withdrawn: it keeps its record and payment, can no longer
 * hand in works, its members' own waiting requests are closed, and they lose the league roles in Discord (#630). Staff never decide on their own team's request.
 * Every decision is logged. No money moves here.
 */
export const decide = mutation({
  args: t.Object({ withdrawalId: t.String(), decision: t.Union([t.Literal("confirmed"), t.Literal("refused")]), reason: t.Optional(t.String()) }),
  handler: async (ctx, { withdrawalId, decision, reason }) => {
    const { user } = await requirePermission(ctx, "league.withdrawals.review");
    const [row] = await ctx.db.select().from(records).where(eq(records.id, withdrawalId));
    const team = row && (await ctx.db.select().from(leagueTeams).where(eq(leagueTeams.id, row.teamId)))[0];
    if (!row || !team) fail("NOT_FOUND", gone);
    if (row.state !== "waiting") fail("DECIDED", "Pengajuan ini sudah diputuskan atau dibatalkan. Muat ulang daftarnya.");
    const own = await membershipOf(ctx, user.id, team.season);
    if (own?.teamId === team.id) fail("FORBIDDEN", "Pengajuan timmu sendiri diputuskan panitia lain.");
    const why = decision === "refused" ? (reason ?? "").trim().replace(/\s+/g, " ") : null;
    if (decision === "refused" && !why) fail("VALIDATION", "Tulis alasan supaya pengaju tahu kenapa ditolak.");
    if (why && why.length > maxRefusalLength) fail("VALIDATION", `Alasan maksimal ${maxRefusalLength} karakter.`);
    const now = Date.now();
    const label = await withdrawalLabel(ctx, row, team);
    if (decision === "confirmed" && row.kind === "member") {
      const member = await membershipOf(ctx, row.ownerId, team.season);
      if (!member || member.teamId !== team.id) fail("STALE", "Anggota ini sudah tidak ada di tim itu. Tolak pengajuannya dengan alasan itu.");
      if (team.captainId === row.ownerId) fail("CAPTAIN", "Anggota ini sekarang kapten timnya. Ia perlu menyerahkan peran kapten dulu.");
      await removeRow(ctx, team, member);
    }
    if (decision === "confirmed" && row.kind === "removal") {
      const member = row.targetId ? await membershipOf(ctx, row.targetId, team.season) : null;
      if (!member || member.teamId !== team.id) fail("STALE", "Anggota ini sudah tidak ada di tim itu. Tolak pengajuannya dengan alasan itu.");
      if (team.captainId !== row.ownerId) fail("STALE", "Yang mengajukan sudah bukan kapten tim ini. Tolak pengajuannya dengan alasan itu.");
      await removeByCaptain(ctx, team, member, row.ownerId);
    }
    const leaver = decision === "confirmed" ? leaverOf(row) : null;
    if (leaver) for (const other of await requestsOf(ctx, team.id)) if (other.id !== row.id && other.state === "waiting" && leaverOf(other) === leaver) await ctx.db.update(records).set({ state: "cancelled", decidedAt: now }).where(eq(records.id, other.id));
    if (decision === "confirmed" && row.kind === "team") {
      await ctx.db.update(leagueTeams).set({ withdrawnAt: now, updatedAt: now }).where(eq(leagueTeams.id, team.id));
      for (const other of await requestsOf(ctx, team.id)) if (other.id !== row.id && other.state === "waiting") await ctx.db.update(records).set({ state: "cancelled", decidedAt: now }).where(eq(records.id, other.id));
      // A withdrawn team's members lose the league roles in Discord (#630).
      for (const { ownerId } of await membersOf(ctx, team.id)) {
        await ctx.scheduler.runAfter(0, "discordRoles.syncOwner", { ownerId });
      }
      await ctx.db.insert(leaguePaymentLog).values({
        teamId: team.id, season: team.season, kind: "withdrawn", actor: "staff", actorId: user.id, source: "staff",
        key: `withdrawal:${withdrawalId}`, at: now, rebuilt: false,
      });
      await summarizeTeam(ctx, team.id);
    }
    await ctx.db.update(records).set({ state: decision, reason: why, decidedBy: user.id, decidedAt: now }).where(eq(records.id, withdrawalId));
    await logAccess(ctx, { actorId: user.id, targetId: leaverOf(row) ?? row.ownerId, change: "leagueWithdrawalDecision", from: label, to: why ? `refused: ${why}` : "confirmed" });
    await notifyWithdrawals(ctx, team.id);
  },
});
