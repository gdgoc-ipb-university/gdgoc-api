import { desc, eq, inArray, sql } from "drizzle-orm";
import { t } from "elysia";
import { normalizeEmail } from "../../../packages/shared/src/lib/cohort";
import { registrationBatch } from "../../../packages/shared/src/lib/league-import";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { authUser, leagueTeams } from "../../db/schema";
import { ApiError, mutation } from "../../functions";
import { requirePermission } from "../access/permissions";
import { notifyTeam } from "./teams";

// String.trim() in normalizeEmail also strips line terminators, Unicode spaces and the byte order mark.
const trimChars = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

/** Resolve the current captains again on the server, even after a staff preview. */
export const importRegistrations = mutation({
  args: t.Object({ rows: t.Array(t.Object({ email: t.String(), paid: t.Optional(t.Boolean()) }, { additionalProperties: false })) }),
  handler: async (ctx, { rows }) => {
    const { user } = await requirePermission(ctx, "league.manage");
    if (rows.length > registrationBatch) throw new ApiError("VALIDATION", `Maksimal ${registrationBatch} baris sekali kirim.`);
    const result = { registered: 0, updated: 0, unchanged: 0, unmatched: [] as string[] };
    if (!rows.length) return result;
    const emails = rows.map((row) => normalizeEmail(row.email));
    const captains = ctx.db.select({
      id: leagueTeams.id, creationTime: leagueTeams.creationTime, registration: leagueTeams.registration,
      email: sql<string>`lower(btrim(${authUser.email}, ${trimChars}) collate "und-x-icu")`.as("normalized_email"),
    }).from(leagueTeams).innerJoin(authUser, eq(leagueTeams.captainId, authUser.id))
      .where(eq(leagueTeams.season, leagueSeason)).as("captains");
    // The preview's Map keeps the last team in export order when addresses normalize to the same key.
    const teams = await ctx.db.selectDistinctOn([captains.email], {
      id: captains.id, registration: captains.registration, email: captains.email,
    }).from(captains).where(inArray(captains.email, emails))
      .orderBy(captains.email, desc(captains.creationTime), desc(captains.id));
    const byEmail = new Map(teams.map((team) => [team.email, team]));
    const now = Date.now();
    for (const [index, row] of rows.entries()) {
      const team = byEmail.get(emails[index]);
      if (!team) { result.unmatched.push(row.email); continue; }
      const paid = row.paid ?? Boolean(team.registration?.paid);
      if (team.registration?.paid === paid) { result.unchanged++; continue; }
      result[team.registration ? "updated" : "registered"]++;
      const registration = { paid, importedAt: now, importedBy: user.id };
      await ctx.db.update(leagueTeams).set({ registration, updatedAt: now }).where(eq(leagueTeams.id, team.id));
      await notifyTeam(ctx, team.id);
      team.registration = registration;
    }
    return result;
  },
});
