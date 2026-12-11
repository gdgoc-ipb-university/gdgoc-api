import { eq } from "drizzle-orm";
import { Elysia, t } from "elysia";
import { inAudience } from "../../../packages/shared/src/lib/assignment";
import { inCohortRoles } from "../../../packages/shared/src/lib/cohort";
import type { Permission } from "../../../packages/shared/src/lib/permissions";
import type { memberProfiles } from "../../db/schema/members";
import { assignments } from "../../db/schema/programs";
import { ApiError, mutation, type QueryCtx } from "../../functions";
import { type RouteDeps, serve } from "../../routes";
import { requireMember } from "../access/permissions";
import { checkFlag, type FlagResult, solveOf } from "./challenge";
import { enrolledRoles } from "./cohorts";

function notFound(): never { throw new ApiError("NOT_FOUND", "Tugas tidak ditemukan.", 404); }
function closed(): never { throw new ApiError("CLOSED", "Pengumpulan tugas ini sudah ditutup.", 409); }

type Held = { permissions: ReadonlySet<Permission> };
type Reach = Held & { profile: typeof memberProfiles.$inferSelect | null; enrolled: Map<string, string> };

/** The keys that put an account above the tasks: it sets or reviews every one, so it sees all of them and solves none. */
const everyTask: readonly Permission[] = ["assignments.manage", "assignments.review"];
const seesEveryTask = (access: Held) => everyTask.some((key) => access.permissions.has(key));

/** An account's access plus its active enrolments (cohort → role), loaded once for every `reaches` check. */
async function reachOf<A extends Held & { profile: typeof memberProfiles.$inferSelect | null; user: { id: string } }>(ctx: QueryCtx, access: A): Promise<A & Reach> {
  return { ...access, enrolled: await enrolledRoles(ctx, access.user.id) };
}

/**
 * Whether this account may see and submit to the assignment: holders of `assignments.manage` or `assignments.review` see every assignment. A cohort assignment goes to that
 * cohort's active participants with one of its roles; any other goes to the members of its community tags.
 */
function reaches(assignment: typeof assignments.$inferSelect, access: Reach) {
  if (seesEveryTask(access)) return true;
  if (assignment.cohortId) {
    const role = access.enrolled.get(assignment.cohortId);
    return role !== undefined && inCohortRoles({ cohortRoles: assignment.cohortRoles ?? undefined }, role);
  }
  return inAudience({ audience: assignment.audience ?? undefined }, access.profile?.memberType ?? undefined);
}

/**
 * A member's flag for a flag task (#240). Refusals that write nothing throw, as `submit` does; a wrong flag and the rate
 * limit are returned instead, so the wrong try is counted. Those who set or review tasks can see the flag, so they don't solve.
 */
export const submitFlag = mutation({
  args: t.Object({ assignmentId: t.String(), flag: t.String() }),
  handler: async (ctx, args): Promise<FlagResult> => {
    const access = await requireMember(ctx);
    if (seesEveryTask(access)) throw new ApiError("FORBIDDEN", "Tugas flag hanya untuk member; pengelola dan penilai tugas tidak ikut memecahkannya.", 403);
    const [assignment] = await ctx.db.select().from(assignments).where(eq(assignments.id, args.assignmentId));
    if (!assignment || assignment.kind !== "flag" || assignment.status === "draft" || !reaches(assignment, await reachOf(ctx, access))) notFound();
    if (await solveOf(ctx, assignment.id, access.user.id)) throw new ApiError("SOLVED", "Kamu sudah memecahkan tugas ini.", 409);
    if (assignment.status !== "published") closed();
    // Unlike a submission, a solve has no late mark, so the due date ends the task. Without one (#276), closing it does.
    if (assignment.dueAt !== null && Date.now() > assignment.dueAt) throw new ApiError("CLOSED", "Tenggat tugas ini sudah lewat, jadi flag tidak diterima lagi.", 409);
    return checkFlag(ctx, assignment, access.user.id, args.flag);
  },
});

const detail = { tags: ["Assignments"] };
export const assignmentsRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/assignments" })
  .post("/submitFlag", serve(deps, submitFlag), { body: submitFlag.args, detail });
