import { and, eq, gt } from "drizzle-orm";
import { t } from "elysia";
import { inAudience } from "../../packages/shared/src/lib/assignment";
import { inCohortRoles } from "../../packages/shared/src/lib/cohort";
import { leagueSeason } from "../../packages/shared/src/lib/league-team";
import { authSession } from "../db/schema/auth";
import { leagueTeamMembers, leagueTeams } from "../db/schema/league";
import { assignments, enrolments } from "../db/schema/programs";
import { query, type QueryCtx } from "../functions";
import { type AccountAccess, shownAccess } from "../modules/access/permissions";
import { topicPattern } from "./notices";

/** Like assignments.get: flag tasks grade themselves, so there are no per-task reviewers or mentors. */
async function seesChallenge({ db }: QueryCtx, access: AccountAccess, id: string) {
  const [task] = await db.select().from(assignments).where(eq(assignments.id, id));
  if (task?.kind !== "flag") return false;
  if (access.permissions.has("assignments.review")) return true;
  if (task.status === "draft") return false;
  if (access.permissions.has("assignments.manage")) return true;
  if (!task.cohortId) return inAudience({ audience: task.audience ?? undefined }, access.profile?.memberType ?? undefined);
  const rows = await db.select({ role: enrolments.role }).from(enrolments).where(and(
    eq(enrolments.ownerId, access.user.id), eq(enrolments.cohortId, task.cohortId), eq(enrolments.status, "active"),
  ));
  return rows.some(({ role }) => inCohortRoles({ cohortRoles: task.cohortRoles ?? undefined }, role));
}

/** Check the same account the HTTP query sees, except for the view banner which always belongs to the real actor. */
export const canSubscribe = query({
  internal: true, args: t.Object({ topic: t.String() }),
  handler: async (ctx, { topic }) => {
    const { identity, db } = ctx;
    if (!identity?.sessionId || !topicPattern.test(topic)) return false;
    const [session] = await db.select({ id: authSession.id }).from(authSession).where(and(
      eq(authSession.id, identity.sessionId), eq(authSession.userId, identity.subject), gt(authSession.expiresAt, new Date()),
    ));
    if (!session) return false;
    if (topic.startsWith("member:")) return topic === `member:${identity.subject}`;
    const access = await shownAccess(ctx);
    if (!access?.user.emailVerified || !access.active) return false;
    const [group, id] = topic.split(":");
    if (group === "team") {
      if (access.permissions.has("league.view")) return true;
      const [member] = await db.select({ id: leagueTeamMembers.id }).from(leagueTeamMembers)
        .innerJoin(leagueTeams, eq(leagueTeams.id, leagueTeamMembers.teamId)).where(and(
          eq(leagueTeams.id, id), eq(leagueTeams.season, leagueSeason), eq(leagueTeamMembers.season, leagueSeason),
          eq(leagueTeamMembers.ownerId, access.user.id),
        )).limit(1);
      return Boolean(member);
    }
    if (!access.profile?.completedAt) return false;
    if (group === "board") return true;
    if (group === "challenge") return seesChallenge(ctx, access, id);
    if (topic === "staff:documents") return access.permissions.has("league.documents.review");
    if (topic === "staff:withdrawals") return access.permissions.has("league.withdrawals.review");
    if (topic === "staff:support") return access.permissions.has("techSupport.handle");
    return false;
  },
});
