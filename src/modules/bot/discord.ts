import { and, eq, inArray } from "drizzle-orm";
import { t } from "elysia";
import { inAudience, isLate, isStaleReview } from "../../../packages/shared/src/lib/assignment";
import { inCohortRoles } from "../../../packages/shared/src/lib/cohort";
import { trackName } from "../../../packages/shared/src/lib/league-team";
import { discordLinks } from "../../db/schema/discord";
import { memberProfiles } from "../../db/schema/members";
import { assignmentSubmissions, cohorts, enrolments, flagSolves } from "../../db/schema/programs";
import { unique } from "../../db/unique";
import { query, type QueryCtx } from "../../functions";
import { currentLinks } from "../discord/linking";
import { roleFactsOf } from "../discord/role-facts";
import { links, published, taskView } from "./tasks";

async function account(ctx: QueryCtx, discordId: string) {
  const link = unique(await currentLinks(ctx).where(eq(discordLinks.discordId, discordId)).limit(2), "Discord link");
  if (!link) return null;
  const facts = await roleFactsOf(ctx, link.ownerId);
  return facts?.active ? { ownerId: link.ownerId, facts } : null;
}

const args = t.Object({ discordId: t.String() });

export const discordStatus = query({
  internal: true,
  args,
  handler: async (ctx, { discordId }) => {
    const linked = await account(ctx, discordId);
    if (!linked) return { linked: false, member: false, league: null };
    const { onboarded, leagueTrack } = linked.facts;
    return { linked: true, member: onboarded, league: leagueTrack ? { category: leagueTrack, categoryName: trackName(leagueTrack) } : null };
  },
});

// The member's tasks are for DMs. Select only progress, never scores, answers or feedback.
export const discordMember = query({
  internal: true,
  args,
  handler: async (ctx, { discordId }) => {
    const linked = await account(ctx, discordId);
    if (!linked?.facts.onboarded) return null;
    const { ownerId } = linked, { db } = ctx;
    const [profile] = await db.select({ fullName: memberProfiles.fullName, memberType: memberProfiles.memberType })
      .from(memberProfiles).where(eq(memberProfiles.ownerId, ownerId));
    if (!profile) return null;
    const active = await db.select({ cohort: cohorts, role: enrolments.role }).from(enrolments)
      .innerJoin(cohorts, eq(cohorts.id, enrolments.cohortId))
      .where(and(eq(enrolments.ownerId, ownerId), eq(enrolments.status, "active")))
      .orderBy(enrolments.creationTime, enrolments.id);
    const enrolled = new Map(active.map(({ cohort, role }) => [cohort.id, { cohort, role }]));
    const mine = [...enrolled.values()].map(({ cohort, role: key }) => ({
      id: cohort.id, name: cohort.name, role: { key, name: cohort.roles.find((role) => role.key === key)?.name ?? key },
    }));

    const visible = (await published(ctx)).filter(({ task }) => {
      if (!task.cohortId) return inAudience({ audience: task.audience ?? undefined }, profile.memberType ?? undefined);
      const role = enrolled.get(task.cohortId)?.role;
      return role !== undefined && inCohortRoles({ cohortRoles: task.cohortRoles ?? undefined }, role);
    });
    const ids = visible.map(({ task }) => task.id);
    const s = assignmentSubmissions;
    const submissions = await db.select({
      assignmentId: s.assignmentId, submittedAt: s.submittedAt, reviewedAt: s.reviewedAt, revisionRequestedAt: s.revisionRequestedAt,
    }).from(s).where(and(eq(s.ownerId, ownerId), inArray(s.assignmentId, ids)));
    const solves = await db.select({ assignmentId: flagSolves.assignmentId, solvedAt: flagSolves.solvedAt })
      .from(flagSolves).where(and(eq(flagSolves.ownerId, ownerId), inArray(flagSolves.assignmentId, ids)));
    const byTask = new Map(submissions.map((row) => [row.assignmentId, row]));
    const solved = new Map(solves.map((row) => [row.assignmentId, row]));
    const site = links(ctx);
    const tasks = visible.map(({ task, cohort }) => {
      const submission = byTask.get(task.id), solve = task.kind === "flag" && solved.get(task.id);
      const submittedAt = submission?.submittedAt ?? (solve ? solve.solvedAt : null);
      return {
        ...taskView(task, cohort, site),
        progress: {
          submittedAt, late: submittedAt !== null && isLate(submittedAt, task.dueAt),
          reviewed: Boolean(solve || (submission?.reviewedAt && !isStaleReview(submission))),
          revisionRequested: Boolean(submission?.revisionRequestedAt),
        },
      };
    });
    return { name: profile.fullName, cohorts: mine, tasks };
  },
});
