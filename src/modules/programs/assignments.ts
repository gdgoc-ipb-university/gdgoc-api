import { and, asc, desc, eq, sql } from "drizzle-orm";
import { Elysia, t } from "elysia";
import { isDeepStrictEqual } from "node:util";
import { assignmentAudience, assignmentMaxScore, fromJakartaInput, inAudience, isLate, isStaleReview, maxSlugLength, normalizeAssignment, parseRubric, reservedSlugs, slugify, validateAssignment } from "../../../packages/shared/src/lib/assignment";
import { pageSlice } from "../../../packages/shared/src/lib/member-table";
import { attachment, presign } from "../../../packages/shared/src/lib/s3-sign";
import { authUser } from "../../db/schema/auth";
import { inCohortRoles } from "../../../packages/shared/src/lib/cohort";
import type { Permission } from "../../../packages/shared/src/lib/permissions";
import { memberProfiles } from "../../db/schema/members";
import { normalizeFlag, parseFlagPoints, validateFlag, type FlagInput } from "../../../packages/shared/src/lib/flag-task";
import { unique } from "../../db/unique";
import { assignments, assignmentSlugs, assignmentSubmissions, cohorts, flagSolves, submissionFiles } from "../../db/schema/programs";
import { ApiError, mutation, query, type MutationCtx, type QueryCtx } from "../../functions";
import { type RouteDeps, serve } from "../../routes";
import { requireMember, requirePermission } from "../access/permissions";
import { checkFlag, flagOf, type FlagResult, flagSummary, notifyChallenge, pointsOf, removeFlagRows, setFlag, solveOf, solvesOf } from "./challenge";
import { enrolledRoles, mentoredRoles, mentors } from "./cohorts";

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

async function findAssignment(ctx: QueryCtx, slugOrId: string) {
  const id = (await slugOwner(ctx, slugOrId))?.assignmentId ?? slugOrId;
  const [task] = await ctx.db.select().from(assignments).where(eq(assignments.id, id));
  return task;
}

async function cohortOf(ctx: QueryCtx, assignment: typeof assignments.$inferSelect) {
  if (!assignment.cohortId) return null;
  const [cohort] = await ctx.db.select({ name: cohorts.name, slug: cohorts.slug, roles: cohorts.roles }).from(cohorts).where(eq(cohorts.id, assignment.cohortId));
  return cohort ?? null;
}

async function nameOf({ db }: QueryCtx, id: string) {
  const [row] = await db.select({ email: authUser.email, name: authUser.name, fullName: memberProfiles.fullName, campus: memberProfiles.campus })
    .from(authUser).leftJoin(memberProfiles, eq(memberProfiles.ownerId, authUser.id)).where(eq(authUser.id, id));
  return { name: row?.fullName || row?.name || "Member", email: row?.email ?? "", campus: row?.campus ?? "" };
}

async function fileView({ config }: QueryCtx, file: typeof submissionFiles.$inferSelect) {
  const bucket = config.assignmentBucket;
  const url = bucket ? await presign(bucket, {
    method: "GET", key: file.storageId, expiresIn: 900, now: Date.now(), query: { "response-content-disposition": attachment(file.name) },
  }) : null;
  return { id: file.id, name: file.name, contentType: file.contentType, size: file.size, attached: Boolean(file.submissionId), url };
}

async function submissionOf({ db }: QueryCtx, id: string, ownerId: string) {
  return unique(await db.select().from(assignmentSubmissions).where(and(
    eq(assignmentSubmissions.assignmentId, id), eq(assignmentSubmissions.ownerId, ownerId),
  )).limit(2), "member submission");
}

export function byStatusDue({ db }: QueryCtx, status: "published" | "closed", order: "asc" | "desc", limit?: number) {
  const direction = order === "asc" ? asc : desc;
  const rows = db.select().from(assignments).where(eq(assignments.status, status))
    .orderBy(sql`${direction(assignments.dueAt)} nulls last`, direction(assignments.creationTime), direction(assignments.id));
  return limit ? rows.limit(limit) : rows;
}

async function canReview(ctx: QueryCtx, assignment: typeof assignments.$inferSelect, access: Held & { user: { id: string } }) {
  if (access.permissions.has("assignments.review")) return true;
  if (assignment.kind === "flag") return false;
  if ((assignment.reviewers ?? []).includes(access.user.id)) return true;
  return Boolean(assignment.cohortId) && mentors(assignment, await mentoredRoles(ctx, access.user.id));
}

/** Display name for an account: the onboarding name, else the Google name. */
async function reviewView(ctx: QueryCtx, submission: typeof assignmentSubmissions.$inferSelect) {
  return {
    score: submission.score ?? null, breakdown: submission.breakdown ?? null, feedback: submission.feedback ?? null, feedbackDoc: submission.feedbackDoc ?? null, reviewedAt: submission.reviewedAt ?? null,
    reviewerName: submission.reviewedBy ? (await nameOf(ctx, submission.reviewedBy)).name : null,
    stale: isStaleReview(submission), revisionRequestedAt: submission.revisionRequestedAt ?? null,
  };
}

async function workOf({ db }: QueryCtx, ownerId: string) {
  const submissions = await db.select().from(assignmentSubmissions).where(eq(assignmentSubmissions.ownerId, ownerId));
  const solves = await db.select().from(flagSolves).where(eq(flagSolves.ownerId, ownerId));
  return {
    submitted: new Map(submissions.map((row) => [row.assignmentId, row])),
    solved: new Map(solves.map((row) => [row.assignmentId, row])),
  };
}

function memberView(assignment: typeof assignments.$inferSelect, mine: typeof assignmentSubmissions.$inferSelect | null, solve: typeof flagSolves.$inferSelect | null) {
  return {
    id: assignment.id, slug: assignment.slug, title: assignment.title, summary: assignment.description.slice(0, 220), dueAt: assignment.dueAt ?? null, status: assignment.status,
    // A solved flag task counts as handed in, at its solve time, with its locked points.
    kind: assignment.kind ?? null, points: solve?.points ?? null,
    submittedAt: mine?.submittedAt ?? solve?.solvedAt ?? null, late: mine ? isLate(mine.submittedAt, assignment.dueAt) : false,
    maxScore: assignmentMaxScore({ maxScore: assignment.maxScore ?? undefined }), score: mine?.score ?? null, reviewedAt: mine?.reviewedAt ?? null, stale: mine ? isStaleReview(mine) : false,
    revisionRequestedAt: mine?.revisionRequestedAt ?? null,
  };
}

/** The member's nearest tasks for the overview and the profile's counts: up to 100 open and 50 closed of each kind of deadline. */
export const list = query({
  args: t.Object({}),
  handler: async (ctx) => {
    const access = await reachOf(ctx, await requireMember(ctx));
    const { user } = access;
    // Open tasks soonest deadline first, closed ones latest first; those without a deadline after each.
    const [open, ended] = await Promise.all([byStatusDue(ctx, "published", "asc", 100), byStatusDue(ctx, "closed", "desc", 50)]);
    const { submitted, solved } = await workOf(ctx, user.id);
    return [...open, ...ended].filter((assignment) => reaches(assignment, access)).map((assignment) =>
      memberView(assignment, submitted.get(assignment.id) ?? null, assignment.kind === "flag" ? solved.get(assignment.id) ?? null : null));
  },
});

/**
 * One page of the member's Tugas tab (#787): the tasks open now, soonest deadline first, or those closed, latest first;
 * tasks without a deadline come after each. `counts` gives both tabs. It reads both statuses' tasks in their
 * `by_status_due` ranges and the member's own submissions and solves in one `by_owner` range each, so nothing is read
 * per task, and every closed task can be reached.
 */
export const mine = query({
  args: t.Object({ status: t.Union([t.Literal("published"), t.Literal("closed")]), page: t.Number(), pageSize: t.Number() }),
  handler: async (ctx, { status, page, pageSize }) => {
    const access = await reachOf(ctx, await requireMember(ctx));
    const [open, ended, { submitted, solved }] = await Promise.all([
      byStatusDue(ctx, "published", "asc"), byStatusDue(ctx, "closed", "desc"), workOf(ctx, access.user.id),
    ]);
    const tabs = { published: open.filter((assignment) => reaches(assignment, access)), closed: ended.filter((assignment) => reaches(assignment, access)) };
    const shown = tabs[status];
    const slice = pageSlice(shown.length, page, pageSize);
    return {
      rows: shown.slice(slice.start, slice.end).map((assignment) => memberView(assignment, submitted.get(assignment.id) ?? null, assignment.kind === "flag" ? solved.get(assignment.id) ?? null : null)),
      counts: { published: tabs.published.length, closed: tabs.closed.length },
      total: shown.length, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount,
    };
  },
});

export const get = query({
  // A slug (current or previous) or, for older links, the assignment ID.
  args: t.Object({ id: t.String() }),
  handler: async (ctx, args) => {
    const access = await reachOf(ctx, await requireMember(ctx));
    const { user } = access;
    const assignment = await findAssignment(ctx, args.id);
    const canManage = access.permissions.has("assignments.manage");
    const reviews = Boolean(assignment) && await canReview(ctx, assignment!, access);
    // Outside the audience the assignment does not exist for this member, even if they submitted before it was narrowed.
    if (!assignment || (!reviews && (assignment.status === "draft" || !reaches(assignment, access)))) return null;
    const submission = await submissionOf(ctx, assignment.id, user.id);
    const files = await ctx.db.select().from(submissionFiles)
      .where(and(eq(submissionFiles.ownerId, user.id), eq(submissionFiles.assignmentId, assignment.id)))
      .orderBy(submissionFiles.createdAt, submissionFiles.id);
    return {
      assignment, canManage, canReview: reviews, cohort: reviews ? await cohortOf(ctx, assignment) : null,
      // Staff see who reviews this assignment; reviewers do not need the list.
      reviewers: canManage ? await Promise.all((assignment.reviewers ?? []).map(async (ownerId) => ({ ownerId, name: (await nameOf(ctx, ownerId)).name }))) : [],
      // A flag task's flag, for staff only (#240); members never get it from any query. Everyone gets its points and solves.
      flag: canManage && assignment.kind === "flag" ? (await flagOf(ctx, assignment.id))?.flag ?? "" : null,
      challenge: assignment.kind === "flag" ? await flagSummary(ctx, assignment, user.id) : null,
      submission: submission && { id: submission.id, answer: submission.answer, answerDoc: submission.answerDoc ?? null, revision: submission.revision, submittedAt: submission.submittedAt, late: isLate(submission.submittedAt, assignment.dueAt), ...(await reviewView(ctx, submission)) },
      files: await Promise.all(files.map((file) => fileView(ctx, file))),
    };
  },
});

const detail = { tags: ["Assignments"] };
export const assignmentsRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/assignments" })
  .post("/list", serve(deps, list), { body: list.args, detail })
  .post("/mine", serve(deps, mine), { body: mine.args, detail })
  .post("/get", serve(deps, get), { body: get.args, detail })
  .post("/slugPreview", serve(deps, slugPreview), { body: slugPreview.args, detail })
  .post("/create", serve(deps, create), { body: create.args, detail })
  .post("/update", serve(deps, update), { body: update.args, detail })
  .post("/setStatus", serve(deps, setStatus), { body: setStatus.args, detail })
  .post("/remove", serve(deps, remove), { body: remove.args, detail })
  .post("/submitFlag", serve(deps, submitFlag), { body: submitFlag.args, detail });
