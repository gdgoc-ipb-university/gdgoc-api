import { desc, eq, sql } from "drizzle-orm";
import { t } from "elysia";
import { assignmentMaxScore, isLate, isStaleReview } from "../../../packages/shared/src/lib/assignment";
import { authUser } from "../../db/schema/auth";
import { memberProfiles } from "../../db/schema/members";
import { appreciations, assignments, assignmentSubmissions } from "../../db/schema/programs";
import { query } from "../../functions";
import { requirePermission } from "../access/permissions";
import { profileOf } from "../members/members";
import { memberRows } from "./rows";

/**
 * Everything staff need about one member, from convex/dashboard.ts: the profile, their assignment submissions and sent
 * Apresiasi (never drafts), the assignments they review, and who last changed their access. Ids are `id`, as rows'.
 */
export const member = query({
  args: t.Object({ ownerId: t.String() }),
  handler: async (ctx, { ownerId }) => {
    await requirePermission(ctx, "members.view");
    const profile = await profileOf(ctx.db, ownerId);
    if (!profile?.completedAt) return null;
    const { db, config } = ctx;
    const [[row], submissions, sent, reviewing] = await Promise.all([
      memberRows(ctx, [profile]),
      db.select({ submission: assignmentSubmissions, assignment: assignments }).from(assignmentSubmissions)
        .innerJoin(assignments, eq(assignments.id, assignmentSubmissions.assignmentId)).where(eq(assignmentSubmissions.ownerId, ownerId)),
      db.select().from(appreciations).where(eq(appreciations.ownerId, ownerId)),
      db.select({ id: assignments.id, slug: assignments.slug, title: assignments.title, status: assignments.status }).from(assignments)
        .where(sql`${ownerId} = any(${assignments.reviewers})`).orderBy(desc(assignments.updatedAt), desc(assignments.creationTime), desc(assignments.id)),
    ]);
    const updaterId = profile.accessUpdatedBy;
    const [updater] = updaterId
      ? await db.select({ profile: memberProfiles.fullName, account: authUser.name }).from(authUser)
        .leftJoin(memberProfiles, eq(memberProfiles.ownerId, authUser.id)).where(eq(authUser.id, updaterId))
      : [];
    return {
      ...row!,
      // For the correction form (gdgoc-web#235): the kind as stored, and the revision a correction must match.
      institutionKind: profile.institutionKind ?? null, revision: profile.revision,
      // Whether the Discord role sync is on, for the Discord fact (gdgoc-web#243).
      discordRoleSync: { configured: Boolean(config.discord && config.discordRoles.map), problem: config.discordRoles.problem },
      accessUpdatedBy: updaterId ? updater?.profile || updater?.account || "Pengurus" : null,
      submissions: submissions.map(({ submission, assignment }) => ({
        id: submission.id, assignmentId: assignment.id, slug: assignment.slug, title: assignment.title, status: assignment.status,
        submittedAt: submission.submittedAt, late: isLate(submission.submittedAt, assignment.dueAt),
        score: submission.score ?? null, maxScore: assignmentMaxScore({ maxScore: assignment.maxScore ?? undefined }), reviewedAt: submission.reviewedAt ?? null,
        stale: isStaleReview(submission), revisionRequestedAt: submission.revisionRequestedAt ?? null,
      })).sort((a, b) => b.submittedAt - a.submittedAt),
      appreciations: sent.filter((doc) => doc.status !== "draft").sort((a, b) => b.updatedAt - a.updatedAt).map((doc) => ({
        id: doc.id, achievement: doc.values.achievement, level: doc.values.level, status: doc.status, submittedAt: doc.submittedAt ?? doc.updatedAt, postUrl: doc.postUrl ?? null,
      })),
      drafts: sent.filter((doc) => doc.status === "draft").length,
      reviewing,
    };
  },
});
