import { and, asc, eq } from "drizzle-orm";
import { leagueDocuments, leagueTeamMembers, leagueTeams } from "../../db/schema/league";
import type { MutationCtx } from "../../functions";

/**
 * Takes one member row out of its team and keeps the team valid: the earliest other member becomes captain when the
 * captain went. With no one left, an unregistered team is deleted; a registered one (imported, or locked by "Daftar")
 * stays, flagged without a captain, so staff see that a registered team lost its members. The member's registration
 * documents go with the row, the files by the `leagueDocuments.purge` job, and their league roles in Discord come off
 * (gdgoc-web#630). From convex/league.ts, where leaving, removal and a confirmed withdrawal call it too (#12).
 */
export async function removeRow(
  { db, scheduler }: MutationCtx,
  team: typeof leagueTeams.$inferSelect,
  row: typeof leagueTeamMembers.$inferSelect,
) {
  await db.delete(leagueTeamMembers).where(eq(leagueTeamMembers.id, row.id));
  await scheduler.runAfter(0, "discordRoles.syncOwner", { ownerId: row.ownerId });
  const documents = await db.delete(leagueDocuments).where(and(eq(leagueDocuments.teamId, team.id), eq(leagueDocuments.ownerId, row.ownerId)))
    .returning({ key: leagueDocuments.key });
  if (documents.length) await scheduler.runAfter(0, "leagueDocuments.purge", { keys: documents.map(({ key }) => key) });
  const [next] = await db.select({ ownerId: leagueTeamMembers.ownerId }).from(leagueTeamMembers).where(eq(leagueTeamMembers.teamId, team.id))
    .orderBy(asc(leagueTeamMembers.joinedAt), asc(leagueTeamMembers.creationTime)).limit(1);
  if (!next && !team.registration && !team.registrationLock) {
    await db.delete(leagueTeams).where(eq(leagueTeams.id, team.id));
    return;
  }
  const captainId = !next ? null : team.captainId === row.ownerId ? next.ownerId : team.captainId;
  await db.update(leagueTeams).set({ captainId, updatedAt: Date.now() }).where(eq(leagueTeams.id, team.id));
}
