import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { assignmentPath, inAudience } from "../../../packages/shared/src/lib/assignment";
import { siteLinks, type SiteLinks } from "../../../packages/shared/src/lib/bot-api";
import { assignments, cohorts as cohortRows } from "../../db/schema/programs";
import type { QueryCtx } from "../../functions";

export type TaskView = ReturnType<typeof taskView>;
type Task = typeof assignments.$inferSelect;
export type Cohort = typeof cohortRows.$inferSelect;
export const links = ({ config }: Pick<QueryCtx, "config">) => siteLinks({ SITE_URL: config.siteUrl, LEAGUE_URL: config.leagueUrl });

/**
 * Whether members can see the task on the site: published (late work is accepted until staff close it), and either for
 * a cohort, whose participants see it, or for community tags that include Member. Drafts, closed tasks, Core Team or
 * BoD only tasks, and tasks from before audiences (Core Team) are left out.
 */
function shownToMembers(task: Task) {
  return task.status === "published" && (task.cohortId !== null || inAudience({ audience: task.audience ?? undefined }, "member"));
}

export function taskView(task: Task, cohort: Cohort | null, site: SiteLinks) {
  return {
    id: task.id, title: task.title, kind: task.kind === "flag" ? "flag" as const : "regular" as const,
    // `roles` are the cohort role keys the task is for; empty means every role.
    cohort: cohort && { id: cohort.id, name: cohort.name, roles: [...(task.cohortRoles ?? [])] },
    // Both null for a task without a deadline (#276).
    dueAt: task.dueAt ?? null, dueAtIso: task.dueAt === null ? null : new Date(task.dueAt).toISOString(), url: site.page(assignmentPath({ _id: task.id, slug: task.slug ?? undefined })),
    publishedAt: task.publishedAt ?? null, updatedAt: task.updatedAt,
  };
}

// Match the two capped ranges in byStatusDue. A task without a deadline follows every dated one.
export async function published({ db }: QueryCtx) {
  const range = (dated: boolean) => db.select({ task: assignments, cohort: cohortRows }).from(assignments)
    .leftJoin(cohortRows, eq(cohortRows.id, assignments.cohortId))
    .where(and(eq(assignments.status, "published"), dated ? isNotNull(assignments.dueAt) : isNull(assignments.dueAt)))
    .orderBy(assignments.dueAt, assignments.creationTime, assignments.id).limit(200);
  return [...await range(true), ...await range(false)];
}

export async function openTasks(ctx: QueryCtx, site: SiteLinks) {
  const views: TaskView[] = [];
  for (const { task, cohort } of await published(ctx)) {
    if (!shownToMembers(task) || (task.cohortId && !cohort)) continue;
    views.push(taskView(task, cohort, site));
  }
  return views;
}
