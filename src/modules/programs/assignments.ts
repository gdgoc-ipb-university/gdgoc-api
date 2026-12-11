import { eq } from "drizzle-orm";
import { Elysia, t } from "elysia";
import { isDeepStrictEqual } from "node:util";
import { assignmentAudience, assignmentMaxScore, fromJakartaInput, inAudience, maxSlugLength, normalizeAssignment, parseRubric, reservedSlugs, slugify, validateAssignment } from "../../../packages/shared/src/lib/assignment";
import { inCohortRoles } from "../../../packages/shared/src/lib/cohort";
import type { Permission } from "../../../packages/shared/src/lib/permissions";
import type { memberProfiles } from "../../db/schema/members";
import { normalizeFlag, parseFlagPoints, validateFlag, type FlagInput } from "../../../packages/shared/src/lib/flag-task";
import { unique } from "../../db/unique";
import { assignments, assignmentSlugs, assignmentSubmissions, cohorts, submissionFiles } from "../../db/schema/programs";
import { ApiError, mutation, query, type MutationCtx, type QueryCtx } from "../../functions";
import { type RouteDeps, serve } from "../../routes";
import { requireMember, requirePermission } from "../access/permissions";
import { checkFlag, flagOf, type FlagResult, notifyChallenge, pointsOf, removeFlagRows, setFlag, solveOf, solvesOf } from "./challenge";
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

const submissionsOf = ({ db }: QueryCtx, id: string) =>
  db.select().from(assignmentSubmissions).where(eq(assignmentSubmissions.assignmentId, id))
    .orderBy(assignmentSubmissions.submittedAt, assignmentSubmissions.creationTime, assignmentSubmissions.id);

const memberType = t.Union([t.Literal("member"), t.Literal("core"), t.Literal("bod")]);
const assignmentInput = t.Object({
  title: t.String(), slug: t.Optional(t.String()), description: t.String(), descriptionDoc: t.Optional(t.String()), dueAt: t.String(), noDue: t.Optional(t.Boolean()), maxScore: t.Optional(t.String()),
  rubric: t.Optional(t.Array(t.Object({ name: t.String(), max: t.String() }))), audience: t.Optional(t.Array(memberType)),
  cohortId: t.Optional(t.Union([t.String(), t.Null()])), cohortRoles: t.Optional(t.Array(t.String())),
  flag: t.Optional(t.Object({ flag: t.String(), maxPoints: t.String(), minPoints: t.String(), decrement: t.String() })),
});

function conflict(): never {
  throw new ApiError("CONFLICT", "Data ini berubah di tab atau perangkat lain. Muat ulang untuk memakai versi terbaru.", 409);
}

function cleanAssignment(values: { title: string; slug?: string; description: string; descriptionDoc?: string; dueAt: string; noDue?: boolean; maxScore?: string; rubric?: { name: string; max: string }[]; audience?: NonNullable<typeof assignments.$inferSelect["audience"]>; cohortId?: string | null; cohortRoles?: string[] }) {
  const input = { ...values, slug: values.slug ?? "", maxScore: values.maxScore ?? "", rubric: values.rubric ?? [] };
  const errors = validateAssignment(input);
  if (Object.keys(errors).length) throw new ApiError("VALIDATION", "Lengkapi isian yang ditandai.", 400, errors);
  const clean = normalizeAssignment(input);
  const rubric = clean.rubric!.length ? parseRubric(clean.rubric!) : undefined;
  return {
    // Explicit nulls clear previously saved fields when an edit removes the deadline, document or rubric.
    values: { title: clean.title, slug: clean.slug, description: clean.description, descriptionDoc: clean.descriptionDoc ?? null, dueAt: clean.noDue ? null : fromJakartaInput(clean.dueAt), maxScore: Number(clean.maxScore), rubric: rubric ?? null, audience: clean.audience! },
    cohortRoles: clean.cohortRoles ?? [],
  };
}

/** A flag task's flag and points, checked like the other fields. Flag tasks carry no score or rubric. */
function cleanFlag(input: FlagInput) {
  const errors = validateFlag(input);
  if (Object.keys(errors).length) throw new ApiError("VALIDATION", "Lengkapi isian flag yang ditandai.", 400, errors);
  return { flag: normalizeFlag(input).flag, fields: { kind: "flag" as const, ...parseFlagPoints(input), maxScore: null, rubric: null } };
}

/**
 * The cohort and roles a task is for, checked against the cohort. Choosing every role is stored as no roles, which means
 * all of them, including a role added later. Without a cohort the task goes to its community tags.
 */
async function cohortTarget(ctx: MutationCtx, cohortId: string | null | undefined, roles: string[]) {
  if (!cohortId) return { cohortId: null, cohortRoles: null };
  const [cohort] = await ctx.db.select().from(cohorts).where(eq(cohorts.id, cohortId));
  if (!cohort) throw new ApiError("VALIDATION", "Program tidak ditemukan.", 400, { cohortId: "Program tidak ditemukan." });
  const keys = cohort.roles.map((role) => role.key);
  const unknown = roles.find((role) => !keys.includes(role));
  if (unknown) throw new ApiError("VALIDATION", `Peran “${unknown}” tidak ada di ${cohort.name}.`, 400, { cohortRoles: "Muat ulang untuk memakai peran terbaru." });
  return { cohortId, cohortRoles: keys.every((key) => roles.includes(key)) ? null : keys.filter((key) => roles.includes(key)) };
}

/** The cohort a task is for, with its roles, so its badge can say "Untuk GDGoC Catalyst 2026/27 · Hacker"; null for a community task. */
async function slugOwner(ctx: QueryCtx, slug: string) {
  return unique(await ctx.db.select().from(assignmentSlugs).where(eq(assignmentSlugs.slug, slug)).limit(2), "assignment slug");
}

/** The requested slug, or the first free `-2`, `-3`… variant. A slug this assignment used before stays its own. */
async function availableSlug(ctx: QueryCtx, requested: string, id?: string) {
  const base = slugify(requested) || "tugas";
  for (let n = 1; n <= 500; n++) {
    const suffix = n === 1 ? "" : `-${n}`;
    const candidate = base.slice(0, maxSlugLength - suffix.length).replace(/-+$/, "") + suffix;
    if (reservedSlugs.includes(candidate)) continue;
    const owner = await slugOwner(ctx, candidate);
    if (!owner || owner.assignmentId === id) return candidate;
  }
  throw new ApiError("VALIDATION", "Slug ini sudah terlalu sering dipakai. Pilih slug lain.");
}

async function claimSlug(ctx: MutationCtx, id: string, slug: string) {
  if (!(await slugOwner(ctx, slug))) await ctx.db.insert(assignmentSlugs).values({ slug, assignmentId: id });
}

/** The slug a create or update would receive, for live feedback in the form. */
export const slugPreview = query({
  args: t.Object({ slug: t.String(), id: t.Optional(t.String()) }),
  handler: async (ctx, { slug, id }) => {
    await requirePermission(ctx, "assignments.manage");
    return availableSlug(ctx, slug.slice(0, 200), id);
  },
});

export const create = mutation({
  args: t.Object({ values: assignmentInput, publish: t.Boolean() }),
  handler: async (ctx, { values, publish }) => {
    const { user } = await requirePermission(ctx, "assignments.manage");
    const now = Date.now();
    const { values: clean, cohortRoles } = cleanAssignment(values);
    const flag = values.flag && cleanFlag(values.flag);
    const slug = await availableSlug(ctx, clean.slug);
    const [{ id }] = await ctx.db.insert(assignments).values({
      ...clean, ...flag?.fields, ...(await cohortTarget(ctx, values.cohortId, cohortRoles)), slug, status: publish ? "published" : "draft", revision: 0,
      createdBy: user.id, createdAt: now, updatedAt: now, ...(publish ? { publishedAt: now } : {}),
    }).returning({ id: assignments.id });
    await claimSlug(ctx, id, slug);
    if (flag) await setFlag(ctx, id, flag.flag, user.id);
    return id;
  },
});

export const update = mutation({
  args: t.Object({ id: t.String(), revision: t.Number(), values: assignmentInput }),
  handler: async (ctx, args) => {
    const { user } = await requirePermission(ctx, "assignments.manage");
    const [doc] = await ctx.db.select().from(assignments).where(eq(assignments.id, args.id));
    if (!doc) notFound();
    const { values: clean, cohortRoles } = cleanAssignment(args.values);
    if (args.values.flag && doc.kind !== "flag") throw new ApiError("VALIDATION", "Jenis tugas tidak bisa diubah setelah dibuat.");
    // A flag task keeps its flag and points when the tab sends none; new points apply to later solves only.
    const stored = doc.kind === "flag" ? await flagOf(ctx, doc.id) : null;
    const flag = doc.kind !== "flag" ? null : args.values.flag ? cleanFlag(args.values.flag)
      : { flag: stored?.flag ?? "", fields: { kind: "flag" as const, ...pointsOf(doc), maxScore: null, rubric: null } };
    // Keep the current slug unless a different one was requested.
    const slug = args.values.slug === undefined && doc.slug ? doc.slug : await availableSlug(ctx, clean.slug, doc.id);
    // A tab from before audiences or cohorts sends none; it must not move the assignment to the default.
    const target = args.values.cohortId === undefined ? { cohortId: doc.cohortId, cohortRoles: doc.cohortRoles } : await cohortTarget(ctx, args.values.cohortId, cohortRoles);
    const values = { ...clean, ...flag?.fields, slug, audience: args.values.audience === undefined ? assignmentAudience({ audience: doc.audience ?? undefined }) : clean.audience, ...target };
    if (doc.revision !== args.revision) {
      // A retried request after an acknowledged write is not a conflict.
      if (doc.title === values.title && doc.slug === values.slug && doc.description === values.description && doc.descriptionDoc === values.descriptionDoc && doc.dueAt === values.dueAt && (flag || assignmentMaxScore({ maxScore: doc.maxScore ?? undefined }) === values.maxScore) && isDeepStrictEqual(doc.rubric, values.rubric) && isDeepStrictEqual(assignmentAudience({ audience: doc.audience ?? undefined }), values.audience)
        && doc.cohortId === values.cohortId && isDeepStrictEqual(doc.cohortRoles, values.cohortRoles)
        && (!flag || (isDeepStrictEqual(pointsOf(doc), pointsOf({ ...doc, ...flag.fields })) && stored?.flag === flag.flag))) return doc.slug;
      conflict();
    }
    await ctx.db.update(assignments).set({ ...values, revision: doc.revision + 1, updatedAt: Date.now() }).where(eq(assignments.id, doc.id));
    if (doc.kind === "flag") await notifyChallenge(ctx, doc.id);
    await claimSlug(ctx, doc.id, slug);
    if (flag) await setFlag(ctx, doc.id, flag.flag, user.id);
    return slug;
  },
});

export const setStatus = mutation({
  args: t.Object({ id: t.String(), revision: t.Number(), status: t.Union([t.Literal("draft"), t.Literal("published"), t.Literal("closed")]) }),
  handler: async (ctx, args) => {
    await requirePermission(ctx, "assignments.manage");
    const [doc] = await ctx.db.select().from(assignments).where(eq(assignments.id, args.id));
    if (!doc) notFound();
    if (doc.status === args.status) return null;
    if (doc.revision !== args.revision) conflict();
    if (args.status === "draft" && (await submissionsOf(ctx, doc.id)).length) {
      throw new ApiError("VALIDATION", "Tugas yang sudah menerima kiriman tidak bisa dikembalikan ke draft. Tutup tugas untuk menghentikan pengumpulan.");
    }
    if (args.status === "draft" && (await solvesOf(ctx, doc.id)).length) {
      throw new ApiError("VALIDATION", "Tugas yang sudah dipecahkan tidak bisa dikembalikan ke draft. Tutup tugas untuk menghentikan pengumpulan flag.");
    }
    const now = Date.now();
    await ctx.db.update(assignments).set({ status: args.status, revision: doc.revision + 1, updatedAt: now, publishedAt: doc.publishedAt ?? (args.status === "published" ? now : undefined) }).where(eq(assignments.id, doc.id));
    if (doc.kind === "flag") await notifyChallenge(ctx, doc.id);
  },
});

export const remove = mutation({
  args: t.Object({ id: t.String(), revision: t.Number() }),
  handler: async (ctx, args) => {
    await requirePermission(ctx, "assignments.manage");
    const [doc] = await ctx.db.select().from(assignments).where(eq(assignments.id, args.id));
    if (!doc) return null;
    if (doc.revision !== args.revision) conflict();
    if ((await submissionsOf(ctx, doc.id)).length) throw new ApiError("VALIDATION", "Tugas yang sudah menerima kiriman tidak bisa dihapus. Tutup tugas sebagai gantinya.");
    if ((await solvesOf(ctx, doc.id)).length) throw new ApiError("VALIDATION", "Tugas yang sudah dipecahkan tidak bisa dihapus. Tutup tugas sebagai gantinya.");
    const files = await ctx.db.delete(submissionFiles).where(eq(submissionFiles.assignmentId, doc.id)).returning({ key: submissionFiles.storageId });
    if (files.length) await ctx.scheduler.runAfter(0, "assignments.purgeFiles", { keys: files.map((row) => row.key) });
    await removeFlagRows(ctx, doc.id);
    await ctx.db.delete(assignmentSlugs).where(eq(assignmentSlugs.assignmentId, doc.id));
    await ctx.db.delete(assignments).where(eq(assignments.id, doc.id));
    if (doc.kind === "flag") await notifyChallenge(ctx, doc.id);
    return null;
  },
});

const detail = { tags: ["Assignments"] };
export const assignmentsRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/assignments" })
  .post("/slugPreview", serve(deps, slugPreview), { body: slugPreview.args, detail })
  .post("/create", serve(deps, create), { body: create.args, detail })
  .post("/update", serve(deps, update), { body: update.args, detail })
  .post("/setStatus", serve(deps, setStatus), { body: setStatus.args, detail })
  .post("/remove", serve(deps, remove), { body: remove.args, detail })
  .post("/submitFlag", serve(deps, submitFlag), { body: submitFlag.args, detail });
