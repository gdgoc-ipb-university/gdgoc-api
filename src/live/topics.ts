import { and, eq, gt } from "drizzle-orm";
import { t } from "elysia";
import { leagueSeason } from "../../packages/shared/src/lib/league-team";
import { authSession } from "../db/schema/auth";
import { leagueTeamMembers, leagueTeams } from "../db/schema/league";
import { assignments } from "../db/schema/programs";
import { query } from "../functions";
import { shownAccess } from "../modules/access/permissions";
import { assignmentVisibility } from "../modules/programs/assignments";
import { topicPattern } from "./notices";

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
    if (group === "challenge") {
      const [task] = await db.select().from(assignments).where(eq(assignments.id, id));
      return task?.kind === "flag" && await assignmentVisibility(ctx, task, access) !== null;
    }
    if (topic === "staff:documents") return access.permissions.has("league.documents.review");
    if (topic === "staff:withdrawals") return access.permissions.has("league.withdrawals.review");
    if (topic === "staff:support") return access.permissions.has("techSupport.handle");
    return false;
  },
});
