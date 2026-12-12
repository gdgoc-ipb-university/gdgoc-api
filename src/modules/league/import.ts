import { and, eq, inArray } from "drizzle-orm";
import { t } from "elysia";
import { normalizeEmail } from "../../../packages/shared/src/lib/cohort";
import { registrationBatch } from "../../../packages/shared/src/lib/league-import";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { authUser, leagueTeams } from "../../db/schema";
import { ApiError, mutation } from "../../functions";
import { requirePermission } from "../access/permissions";
import { notifyTeam } from "./teams";

/** Resolve the current captains again on the server, even after a staff preview. */
export const importRegistrations = mutation({
  args: t.Object({ rows: t.Array(t.Object({ email: t.String(), paid: t.Optional(t.Boolean()) }, { additionalProperties: false })) }),
  handler: async (ctx, { rows }) => {
    const { user } = await requirePermission(ctx, "league.manage");
    if (rows.length > registrationBatch) throw new ApiError("VALIDATION", `Maksimal ${registrationBatch} baris sekali kirim.`);
    const teams = await ctx.db.select({ team: leagueTeams, email: authUser.email }).from(leagueTeams)
      .innerJoin(authUser, eq(leagueTeams.captainId, authUser.id))
      .where(and(eq(leagueTeams.season, leagueSeason), inArray(authUser.email, rows.map((row) => normalizeEmail(row.email)))));
    const byEmail = new Map(teams.map(({ team, email }) => [normalizeEmail(email), team]));
    const result = { registered: 0, updated: 0, unchanged: 0, unmatched: [] as string[] };
    const now = Date.now();
    for (const row of rows) {
      const team = byEmail.get(normalizeEmail(row.email));
      if (!team) { result.unmatched.push(row.email); continue; }
      const paid = row.paid ?? Boolean(team.registration?.paid);
      if (team.registration?.paid === paid) { result.unchanged++; continue; }
      result[team.registration ? "updated" : "registered"]++;
      const registration = { paid, importedAt: now, importedBy: user.id };
      await ctx.db.update(leagueTeams).set({ registration, updatedAt: now }).where(eq(leagueTeams.id, team.id));
      await notifyTeam(ctx, team.id);
      byEmail.set(normalizeEmail(row.email), { ...team, registration });
    }
    return result;
  },
});
