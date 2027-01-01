import { and, asc, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { Elysia, t } from "elysia";
import { isDeepStrictEqual } from "node:util";
import { submissionFilters, type SubmissionFilter, type RubricScore, assignmentListFilters, type AssignmentListFilter, matchesAssignment, submissionState, assignmentLimits, cleanFileName, fileProblem, maxFileBytes, maxSubmissionFiles, pendingFileLifetime, assignmentAudience, assignmentMaxScore, fromJakartaInput, inAudience, isLate, isStaleReview, maxSlugLength, normalizeAssignment, parseRubric, reservedSlugs, slugify, validateAssignment } from "../../../packages/shared/src/lib/assignment";
import { parseRichDoc, richField, richLength, richText } from "../../../packages/shared/src/lib/rich-text";
import { pageSlice } from "../../../packages/shared/src/lib/member-table";
import { attachment, presign } from "../../../packages/shared/src/lib/s3-sign";
import { authUser } from "../../db/schema/auth";
import { inCohortRoles } from "../../../packages/shared/src/lib/cohort";
import { permissionCatalog, type Permission } from "../../../packages/shared/src/lib/permissions";
import { memberProfiles } from "../../db/schema/members";
import { normalizeFlag, parseFlagPoints, validateFlag, type FlagInput } from "../../../packages/shared/src/lib/flag-task";
import { after, cursorKey, pageLimit, paginationOpts, toPage } from "../../db/paginate";
import { logAccess } from "../access/access-log";
import { memberOptions } from "../members/options";
import { nameSearch } from "../../db/search";
import { unique } from "../../db/unique";
import { assignments, assignmentSlugs, assignmentSubmissions, cohorts, enrolments, flagSolves, submissionFiles, submissionReviews } from "../../db/schema/programs";
import { action, ApiError, mutation, query, type MutationCtx, type QueryCtx } from "../../functions";
import { type RouteDeps, serve } from "../../routes";
import { accountAccess, type AccountAccess, holdersOf, ownerIds, requireMember, requirePermission, unauthenticated } from "../access/permissions";
import { checkFlag, flagOf, type FlagResult, flagSummary, notifyChallenge, openedTutorial, pointsOf, recordOpen, removeFlagRows, setFlag, setTutorial, solveOf, solvesOf, tutorialOf } from "./challenge";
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

/** A flag task this member may take part in. Those who set or review tasks can see the answer, so they don't. */
async function memberFlagTask(ctx: QueryCtx, id: string, refusal: string) {
  const access = await requireMember(ctx);
  if (seesEveryTask(access)) throw new ApiError("FORBIDDEN", refusal, 403);
  const [assignment] = await ctx.db.select().from(assignments).where(eq(assignments.id, id));
  if (!assignment || assignment.kind !== "flag" || assignment.status === "draft" || !reaches(assignment, await reachOf(ctx, access))) notFound();
  return { assignment, ownerId: access.user.id, solve: await solveOf(ctx, assignment.id, access.user.id) };
}

/** Unlike a submission, a solve has no late mark, so the due date ends the task. Without one (#276), closing it does. */
function requireTakingFlags(assignment: typeof assignments.$inferSelect) {
  if (assignment.status !== "published") closed();
  if (assignment.dueAt !== null && Date.now() > assignment.dueAt) throw new ApiError("CLOSED", "Tenggat tugas ini sudah lewat, jadi flag tidak diterima lagi.", 409);
}

/**
 * A member's flag for a flag task (#240). Refusals that write nothing throw, as `submit` does; a wrong flag and the rate
 * limit are returned instead, so the wrong try is counted. Those who set or review tasks can see the flag, so they don't solve.
 */
export const submitFlag = mutation({
  args: t.Object({ assignmentId: t.String(), flag: t.String() }),
  handler: async (ctx, args): Promise<FlagResult> => {
    const { assignment, ownerId, solve } = await memberFlagTask(ctx, args.assignmentId, "Tugas flag hanya untuk member; pengelola dan penilai tugas tidak ikut memecahkannya.");
    if (solve) throw new ApiError("SOLVED", "Kamu sudah memecahkan tugas ini.", 409);
    requireTakingFlags(assignment);
    return checkFlag(ctx, assignment, ownerId, args.flag);
  },
});

/**
 * Opens a flag task's tutorial and returns it (gdgoc-web#970). Before solving, this costs the member points and first blood,
 * so it is its own mutation and only works while the task takes flags. After solving it is free, also once the task is
 * closed. Opening again returns the text and changes nothing; `get` returns it too from then on.
 */
export const openTutorial = mutation({
  args: t.Object({ assignmentId: t.String() }),
  handler: async (ctx, args) => {
    const { assignment, ownerId, solve } = await memberFlagTask(ctx, args.assignmentId, "Tutorial ini dibuka oleh member yang mengerjakan tugasnya.");
    const tutorial = await tutorialOf(ctx, assignment.id);
    if (!tutorial) throw new ApiError("NO_TUTORIAL", "Tugas ini tidak punya tutorial. Muat ulang halaman untuk melihat versi terbarunya.", 404);
    if (!await openedTutorial(ctx, assignment.id, ownerId)) {
      if (!solve) requireTakingFlags(assignment);
      await recordOpen(ctx, assignment.id, ownerId);
      await notifyChallenge(ctx, assignment.id); // The member's other tabs show the new points.
    }
    return tutorial;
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
  flag: t.Optional(t.Object({ flag: t.String(), maxPoints: t.String(), minPoints: t.String(), decrement: t.String(), tutorial: t.Optional(t.String()), tutorialDoc: t.Optional(t.String()) })),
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
  const { flag, tutorial, tutorialDoc } = normalizeFlag(input);
  return { flag, tutorial: tutorial === undefined ? undefined : { text: tutorial, doc: tutorialDoc ?? null }, fields: { kind: "flag" as const, ...parseFlagPoints(input), maxScore: null, rubric: null } };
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
    if (flag?.tutorial) await setTutorial(ctx, id, flag.tutorial, user.id);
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
      : { flag: stored?.flag ?? "", tutorial: undefined, fields: { kind: "flag" as const, ...pointsOf(doc), maxScore: null, rubric: null } };
    // Keep the current slug unless a different one was requested.
    const slug = args.values.slug === undefined && doc.slug ? doc.slug : await availableSlug(ctx, clean.slug, doc.id);
    // A tab from before audiences or cohorts sends none; it must not move the assignment to the default.
    const target = args.values.cohortId === undefined ? { cohortId: doc.cohortId, cohortRoles: doc.cohortRoles } : await cohortTarget(ctx, args.values.cohortId, cohortRoles);
    const values = { ...clean, ...flag?.fields, slug, audience: args.values.audience === undefined ? assignmentAudience({ audience: doc.audience ?? undefined }) : clean.audience, ...target };
    if (doc.revision !== args.revision) {
      // A retried request after an acknowledged write is not a conflict.
      if (doc.title === values.title && doc.slug === values.slug && doc.description === values.description && doc.descriptionDoc === values.descriptionDoc && doc.dueAt === values.dueAt && (flag || assignmentMaxScore({ maxScore: doc.maxScore ?? undefined }) === values.maxScore) && isDeepStrictEqual(doc.rubric, values.rubric) && isDeepStrictEqual(assignmentAudience({ audience: doc.audience ?? undefined }), values.audience)
        && doc.cohortId === values.cohortId && isDeepStrictEqual(doc.cohortRoles, values.cohortRoles)
        && (!flag || (isDeepStrictEqual(pointsOf(doc), pointsOf({ ...doc, ...flag.fields })) && stored?.flag === flag.flag
          && (!flag.tutorial || isDeepStrictEqual(await tutorialOf(ctx, doc.id) ?? { text: "", doc: null }, flag.tutorial))))) return doc.slug;
      conflict();
    }
    await ctx.db.update(assignments).set({ ...values, revision: doc.revision + 1, updatedAt: Date.now() }).where(eq(assignments.id, doc.id));
    if (doc.kind === "flag") await notifyChallenge(ctx, doc.id);
    await claimSlug(ctx, doc.id, slug);
    if (flag) await setFlag(ctx, doc.id, flag.flag, user.id);
    // A form from before tutorials sends none, which keeps the stored one.
    if (flag?.tutorial) await setTutorial(ctx, doc.id, flag.tutorial, user.id);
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

/** Both assignments.get and live Challenge topics use the member's effective role in each cohort. */
export async function assignmentVisibility(ctx: QueryCtx, assignment: typeof assignments.$inferSelect, access: AccountAccess) {
  if (await canReview(ctx, assignment, access)) return "reviewer";
  if (assignment.status === "draft") return null;
  return reaches(assignment, await reachOf(ctx, access)) ? "member" : null;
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
    const access = await requireMember(ctx);
    const { user } = access;
    const assignment = await findAssignment(ctx, args.id);
    if (!assignment) return null;
    const visibility = await assignmentVisibility(ctx, assignment, access);
    // Outside the audience the assignment does not exist for this member, even if they submitted before it was narrowed.
    if (!visibility) return null;
    const canManage = access.permissions.has("assignments.manage");
    const reviews = visibility === "reviewer";
    const submission = await submissionOf(ctx, assignment.id, user.id);
    const files = await ctx.db.select().from(submissionFiles)
      .where(and(eq(submissionFiles.ownerId, user.id), eq(submissionFiles.assignmentId, assignment.id)))
      .orderBy(submissionFiles.createdAt, submissionFiles.id);
    return {
      assignment: canManage ? assignment : { ...assignment, reviewers: null }, canManage, canReview: reviews, cohort: reviews ? await cohortOf(ctx, assignment) : null,
      // Staff see who reviews this assignment; reviewers do not need the list.
      reviewers: canManage ? await Promise.all((assignment.reviewers ?? []).map(async (ownerId) => ({ ownerId, name: (await nameOf(ctx, ownerId)).name }))) : [],
      // A flag task's flag, for staff only (#240); members never get it from any query. Everyone gets its points and solves.
      flag: canManage && assignment.kind === "flag" ? (await flagOf(ctx, assignment.id))?.flag ?? "" : null,
      // Its tutorial likewise (gdgoc-web#970); a member's copy, once opened, is in `challenge`.
      tutorial: canManage && assignment.kind === "flag" ? await tutorialOf(ctx, assignment.id) : null,
      challenge: assignment.kind === "flag" ? await flagSummary(ctx, assignment, user.id) : null,
      submission: submission && { id: submission.id, answer: submission.answer, answerDoc: submission.answerDoc ?? null, revision: submission.revision, submittedAt: submission.submittedAt, late: isLate(submission.submittedAt, assignment.dueAt), ...(await reviewView(ctx, submission)) },
      files: await Promise.all(files.map((file) => fileView(ctx, file))),
    };
  },
});

async function acceptsFrom(ctx: MutationCtx, assignment: typeof assignments.$inferSelect, ownerId: string) {
  if (assignment.status === "published") return true;
  if (assignment.status !== "closed") return false;
  const mine = await submissionOf(ctx, assignment.id, ownerId);
  return Boolean(mine?.revisionRequestedAt);
}

async function openAssignment(ctx: MutationCtx, id: string, access: Awaited<ReturnType<typeof requireMember>>) {
  const [assignment] = await ctx.db.select().from(assignments).where(eq(assignments.id, id));
  if (!assignment || assignment.status === "draft" || !reaches(assignment, await reachOf(ctx, access))) notFound();
  if (assignment.kind === "flag") flagOnly();
  if (!(await acceptsFrom(ctx, assignment, access.user.id))) closed();
  return assignment;
}

function flagOnly(): never { throw new ApiError("FLAG", "Tugas ini dijawab dengan flag, bukan kiriman."); }

const uploadsOff = () => new ApiError("UPLOADS_OFF", "Penyimpanan berkas belum siap.", 503);
const missingFile = () => new ApiError("NOT_FOUND", "File tidak ditemukan. Unggah ulang file tersebut.", 404);
const folder = (ownerId: string) => `submissions/${ownerId}/`;

/** One signed PUT, scoped to the member, declared type and exact size. */
export const generateUploadUrl = mutation({
  args: t.Object({ assignmentId: t.String(), size: t.Integer(), contentType: t.String() }),
  handler: async (ctx, { assignmentId, size, contentType }) => {
    const access = await requireMember(ctx);
    await openAssignment(ctx, assignmentId, access);
    const bucket = ctx.config.assignmentBucket;
    if (!bucket) throw uploadsOff();
    if (size <= 0 || size > maxFileBytes) throw new ApiError("VALIDATION", "Ukuran file maksimal 10 MB dan tidak boleh kosong.");
    if (!contentType.trim() || contentType.length > 255 || /[\r\n]/.test(contentType)) throw new ApiError("VALIDATION", "Jenis file tidak valid.");
    const now = Date.now(), key = `${folder(access.user.id)}${now}-${crypto.randomUUID()}`;
    const headers = { "content-type": contentType, "content-length": String(size), "if-none-match": "*" };
    const url = await presign(bucket, { method: "PUT", key, now, expiresIn: 300, headers });
    await ctx.scheduler.runAfter(pendingFileLifetime, "assignments.cleanupUploads", { key });
    return { url, storageId: key };
  },
});

const attachArgs = { assignmentId: t.String(), storageId: t.String(), name: t.String() };
const attach = mutation({
  internal: true,
  args: t.Object({ ...attachArgs, size: t.Number(), contentType: t.String() }),
  handler: async (ctx, args): Promise<{ fileId: string } | { error: string }> => {
    const access = await reachOf(ctx, await requireMember(ctx));
    const { user } = access;
    const { storageId, assignmentId, size, contentType } = args;
    const claimed = unique(await ctx.db.select().from(submissionFiles).where(eq(submissionFiles.storageId, storageId)).limit(2), "submission file");
    if (claimed) {
      if (claimed.ownerId === user.id && claimed.assignmentId === assignmentId) return { fileId: claimed.id };
      throw missingFile();
    }
    const issuedAt = Number(storageId.slice(folder(user.id).length).split("-")[0]);
    if (Date.now() >= issuedAt + pendingFileLifetime) throw missingFile();
    const reject = async (error: string) => {
      await ctx.scheduler.runAfter(0, "assignments.purgeFiles", { keys: [storageId] });
      return { error };
    };
    const [assignment] = await ctx.db.select().from(assignments).where(eq(assignments.id, assignmentId));
    if (!assignment || assignment.status === "draft" || !reaches(assignment, access)) return reject("Tugas tidak ditemukan.");
    if (assignment.kind === "flag") return reject("Tugas ini dijawab dengan flag, bukan kiriman.");
    if (!(await acceptsFrom(ctx, assignment, user.id))) return reject("Pengumpulan tugas ini sudah ditutup.");
    const name = cleanFileName(args.name);
    const problem = fileProblem(name, contentType, size);
    if (problem) return reject(problem);
    const existing = await ctx.db.select({ id: submissionFiles.id }).from(submissionFiles)
      .where(and(eq(submissionFiles.ownerId, user.id), eq(submissionFiles.assignmentId, assignmentId))).limit(maxSubmissionFiles * 2);
    if (existing.length >= maxSubmissionFiles * 2) return reject("Terlalu banyak file tersimpan untuk tugas ini. Hapus file yang tidak dipakai terlebih dahulu.");
    const [file] = await ctx.db.insert(submissionFiles).values({
      assignmentId, ownerId: user.id, storageId, name, contentType, size, createdAt: Date.now(),
    }).returning({ fileId: submissionFiles.id });
    return file;
  },
});

/** Only this account's keys reach R2. Read the object's own metadata before the write transaction. */
export const attachFile = action({
  args: t.Object(attachArgs),
  handler: async (ctx, args) => {
    if (!ctx.identity) throw unauthenticated();
    const bucket = ctx.config.assignmentBucket;
    if (!bucket) throw uploadsOff();
    const prefix = folder(ctx.identity.subject);
    if (!args.storageId.startsWith(prefix) || !/^\d{13}-[a-f0-9-]{36}$/.test(args.storageId.slice(prefix.length))) throw missingFile();
    const url = await presign(bucket, { method: "HEAD", key: args.storageId, now: Date.now(), expiresIn: 60 });
    const response = await fetch(url, { method: "HEAD" });
    if (response.status === 404) throw missingFile();
    if (!response.ok) throw new Error(`R2 answered ${response.status} reading submission metadata`);
    const size = Number(response.headers.get("content-length"));
    const contentType = response.headers.get("content-type") ?? "application/octet-stream";
    return ctx.runMutation(attach, { ...args, size, contentType });
  },
});

async function removeFiles(ctx: MutationCtx, files: (typeof submissionFiles.$inferSelect)[]) {
  if (!files.length) return;
  await ctx.db.delete(submissionFiles).where(inArray(submissionFiles.id, files.map((file) => file.id)));
  await ctx.scheduler.runAfter(0, "assignments.purgeFiles", { keys: files.map((file) => file.storageId) });
}

function attachedFiles({ db }: QueryCtx, id: string) {
  return db.select().from(submissionFiles).where(eq(submissionFiles.submissionId, id)).orderBy(submissionFiles.createdAt, submissionFiles.id);
}

export const removeFile = mutation({
  args: t.Object({ fileId: t.String() }),
  handler: async (ctx, { fileId }) => {
    const { user } = await requireMember(ctx);
    const [file] = await ctx.db.select().from(submissionFiles).where(eq(submissionFiles.id, fileId));
    if (!file || file.ownerId !== user.id) return null;
    if (file.submissionId) throw new ApiError("VALIDATION", "File ini bagian dari kiriman. Hapus dari daftar, lalu kirim ulang tugasmu.");
    await removeFiles(ctx, [file]);
    return null;
  },
});

export const submit = mutation({
  // `answerDoc` is the rich-text JSON; older clients send only the plain `answer`.
  args: t.Object({ assignmentId: t.String(), revision: t.Number(), answer: t.String(), answerDoc: t.Optional(t.String()), fileIds: t.Array(t.String()) }),
  handler: async (ctx, args) => {
    const access = await requireMember(ctx);
    const { user } = access;
    const assignment = await openAssignment(ctx, args.assignmentId, access);
    let answer = args.answer.trim();
    let answerDoc: string | undefined;
    if (args.answerDoc !== undefined) {
      const doc = parseRichDoc(args.answerDoc);
      if (!doc) throw new ApiError("VALIDATION", "Format jawaban tidak dikenali. Muat ulang halaman, lalu coba lagi.");
      if (richLength(doc) > assignmentLimits.answer) throw new ApiError("VALIDATION", `Jawaban maksimal ${assignmentLimits.answer} karakter.`);
      answer = richText(doc);
      answerDoc = answer ? JSON.stringify(doc) : undefined;
    }
    const fileIds = [...new Set(args.fileIds)];
    if (answerDoc === undefined && answer.length > assignmentLimits.answer) throw new ApiError("VALIDATION", `Jawaban maksimal ${assignmentLimits.answer} karakter.`);
    if (fileIds.length > maxSubmissionFiles) throw new ApiError("VALIDATION", `Lampirkan maksimal ${maxSubmissionFiles} file.`);
    if (!answer && !fileIds.length) throw new ApiError("VALIDATION", "Tulis jawaban atau lampirkan setidaknya satu file.");
    const existing = await submissionOf(ctx, assignment.id, user.id);
    const previous = existing ? await attachedFiles(ctx, existing.id) : [];
    if ((existing?.revision ?? 0) !== args.revision) {
      const same = existing?.answer === answer && existing.answerDoc === (answerDoc ?? null) && previous.length === fileIds.length && previous.every((file) => fileIds.includes(file.id));
      if (existing && same) return existing.id;
      conflict();
    }
    const files = await ctx.db.select().from(submissionFiles).where(inArray(submissionFiles.id, fileIds));
    if (files.length !== fileIds.length) throw new ApiError("VALIDATION", "Salah satu file tidak ditemukan. Unggah ulang file tersebut.");
    for (const file of files) {
      if (!file || file.ownerId !== user.id || file.assignmentId !== assignment.id || (file.submissionId && file.submissionId !== existing?.id)) {
        throw new ApiError("VALIDATION", "Salah satu file tidak ditemukan. Unggah ulang file tersebut.");
      }
    }
    const submittedAt = Date.now();
    const fields = { answer, answerDoc: answerDoc ?? null, submittedAt };
    let submissionId: string;
    if (existing) {
      submissionId = existing.id;
      await ctx.db.update(assignmentSubmissions).set({ ...fields, revision: existing.revision + 1, revisionRequestedAt: null })
        .where(eq(assignmentSubmissions.id, submissionId));
    } else {
      const [created] = await ctx.db.insert(assignmentSubmissions).values({
        ...fields, assignmentId: assignment.id, ownerId: user.id, revision: 1,
      }).returning({ id: assignmentSubmissions.id });
      submissionId = created.id;
    }
    if (files.length) await ctx.db.update(submissionFiles).set({ submissionId }).where(inArray(submissionFiles.id, fileIds));
    await removeFiles(ctx, previous.filter((file) => !fileIds.includes(file.id)));
    return submissionId;
  },
});

// Cursor pages use the same keyset as Apresiasi, including the stable row-id tie breaker.
function pageKey(cursor: string | null) {
  const key = cursorKey(cursor);
  if (key && (key.length !== 3 || !Number.isFinite(key[0]) || !Number.isFinite(key[1]) || typeof key[2] !== "string")) {
    throw new ApiError("INVALID_ARGUMENT", "Halaman ini tidak dikenali. Muat ulang halaman.");
  }
  return key;
}
const newest = [desc(assignments.updatedAt), desc(assignments.creationTime), desc(assignments.id)];

async function requireStaff(ctx: QueryCtx) {
  const access = await requireMember(ctx);
  if (!seesEveryTask(access)) throw new ApiError("FORBIDDEN", `Akses ini hanya untuk pemegang izin “${permissionCatalog["assignments.manage"].label}”.`, 403);
}

async function withCounts(ctx: QueryCtx, assignment: typeof assignments.$inferSelect) {
  const submissions = await submissionsOf(ctx, assignment.id);
  return {
    ...assignment, cohort: await cohortOf(ctx, assignment), submissionCount: submissions.length,
    solveCount: assignment.kind === "flag" ? (await solvesOf(ctx, assignment.id)).length : 0, lateCount: submissions.filter((item) => isLate(item.submittedAt, assignment.dueAt)).length,
    reviewedCount: submissions.filter((item) => submissionState(item) === "reviewed").length,
  };
}

/** The most recently changed tasks, a cursor page at a time, for the overview's recent tasks. */
export const adminList = query({
  args: t.Object({ paginationOpts }),
  handler: async (ctx, { paginationOpts }) => {
    // A role that only reviews lists every task too, to open the ones to review (#700); changing them needs assignments.manage.
    await requireStaff(ctx);
    const { cursor, numItems } = paginationOpts;
    const key = pageKey(cursor);
    const start = key ? after([assignments.updatedAt, assignments.creationTime, assignments.id], key, "desc") : undefined;
    const rows = await ctx.db.select().from(assignments).where(start).orderBy(...newest).limit(pageLimit(numItems));
    const result = toPage(rows, numItems, (row) => [row.updatedAt, row.creationTime, row.id]);
    return { ...result, page: await Promise.all(result.page.map((assignment) => withCounts(ctx, assignment))) };
  },
});

/**
 * Kelola tugas (#685): one page of every task, most recently changed first, by status with each tab's count after the
 * search, which matches the title or slug. Tasks number in the hundreds at most, so they are read in one range and
 * filtered here; counts are read for the page's tasks only, and each row carries the start of its instructions, not
 * the whole document. The same keys as `adminList`.
 */
export const staffList = query({
  args: t.Object({ search: t.String(), status: t.Union(assignmentListFilters.map((value) => t.Literal(value))), page: t.Number(), pageSize: t.Number() }),
  handler: async (ctx, { search, status, page, pageSize }) => {
    await requireStaff(ctx);
    const all = await ctx.db.select().from(assignments).orderBy(...newest);
    const found = all.filter((assignment) => matchesAssignment({ title: assignment.title, slug: assignment.slug ?? undefined }, search.slice(0, 80)));
    const counts = Object.fromEntries(assignmentListFilters.map((value) => [value, found.filter((assignment) => value === "all" || assignment.status === value).length])) as Record<AssignmentListFilter, number>;
    const matching = found.filter((assignment) => status === "all" || assignment.status === status);
    const slice = pageSlice(matching.length, page, pageSize);
    const rows = await Promise.all(matching.slice(slice.start, slice.end).map(async (assignment) => {
      const row = await withCounts(ctx, assignment);
      return {
        id: row.id, slug: row.slug, title: row.title, summary: row.description.slice(0, 220), status: row.status, kind: row.kind, audience: row.audience,
        cohort: row.cohort, cohortRoles: row.cohortRoles, dueAt: row.dueAt, submissionCount: row.submissionCount, solveCount: row.solveCount,
        lateCount: row.lateCount, reviewedCount: row.reviewedCount,
      };
    }));
    return { rows, total: matching.length, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount, counts };
  },
});

export const maxReviewers = 10;

export const setReviewer = mutation({
  args: t.Object({ id: t.String(), ownerId: t.String(), reviewer: t.Boolean() }),
  handler: async (ctx, args) => {
    const actor = await requirePermission(ctx, "assignments.manage");
    const [assignment] = await ctx.db.select().from(assignments).where(eq(assignments.id, args.id));
    if (!assignment) notFound();
    const current = assignment.reviewers ?? [];
    const log = (from: string, to: string) => logAccess(ctx, { actorId: actor.user.id, targetId: args.ownerId, change: "assignmentReviewer", from, to, assignmentId: assignment.id });
    if (!args.reviewer) {
      if (!current.includes(args.ownerId)) return null;
      await ctx.db.update(assignments).set({ reviewers: current.filter((id) => id !== args.ownerId), updatedAt: Date.now() }).where(eq(assignments.id, assignment.id));
      await log("on", "off");
      return null;
    }
    if (current.includes(args.ownerId)) return null;
    if (assignment.kind === "flag") throw new ApiError("VALIDATION", "Tugas flag dinilai otomatis, jadi tidak memakai penilai.");
    const account = await accountAccess(ctx, args.ownerId);
    if (!account?.profile?.completedAt) throw new ApiError("NOT_FOUND", "Member tidak ditemukan.", 404);
    if (account.profile.deactivatedAt) throw new ApiError("VALIDATION", "Aktifkan kembali akun ini sebelum menjadikannya penilai.");
    if (account.permissions.has("assignments.review")) throw new ApiError("VALIDATION", "Anggota ini sudah bisa menilai semua tugas lewat perannya.");
    if (current.length >= maxReviewers) throw new ApiError("VALIDATION", `Maksimal ${maxReviewers} penilai per tugas.`);
    await ctx.db.update(assignments).set({ reviewers: [...current, args.ownerId], updatedAt: Date.now() }).where(eq(assignments.id, assignment.id));
    await log("off", "on");
    return null;
  },
});

/**
 * The members whose name matches `search` that `setReviewer` would add to this task (#683): active, not an owner, not
 * holding `assignments.review` by a role, and not a reviewer of it already. None for a flag task.
 */
export const reviewerOptions = query({
  args: t.Object({ id: t.String(), search: t.String() }),
  handler: async (ctx, { id, search }) => {
    const viewer = await requirePermission(ctx, "assignments.manage");
    const [assignment] = await ctx.db.select().from(assignments).where(eq(assignments.id, id));
    if (!assignment) notFound();
    if (assignment.kind === "flag") return [];
    const picked = new Set(assignment.reviewers ?? []);
    return memberOptions(ctx, viewer, search, { holds: "assignments.review", skip: (profile) => picked.has(profile.ownerId) });
  },
});

/** Assignments the signed-in member reviews, newest first, with how many submissions wait for a review. */
export const reviewing = query({
  args: t.Object({}),
  handler: async (ctx) => {
    const access = await requireMember(ctx);
    const { user } = access;
    // Those who review every assignment have the full list instead.
    if (access.permissions.has("assignments.review")) return [];
    const recent = await ctx.db.select().from(assignments).orderBy(...newest).limit(200);
    const mentored = await mentoredRoles(ctx, user.id);
    const mine = recent.filter((assignment) => assignment.kind !== "flag" && (assignment.reviewers?.includes(user.id) || mentors(assignment, mentored)));
    return Promise.all(mine.map(async (assignment) => {
      const submissions = await submissionsOf(ctx, assignment.id);
      const waiting = submissions.filter((item) => item.reviewedAt === null || isStaleReview(item)).length;
      return { id: assignment.id, slug: assignment.slug, title: assignment.title, status: assignment.status, dueAt: assignment.dueAt ?? null, cohort: await cohortOf(ctx, assignment), cohortRoles: assignment.cohortRoles, submissionCount: submissions.length, waiting };
    }));
  },
});

async function requireReviewer(ctx: QueryCtx, id: string) {
  const access = await requireMember(ctx);
  const [assignment] = await ctx.db.select().from(assignments).where(eq(assignments.id, id));
  if (!assignment) notFound();
  const staff = access.permissions.has("assignments.review");
  if (!(await canReview(ctx, assignment, access))) {
    throw new ApiError("FORBIDDEN", "Akses ini hanya untuk pemegang izin “Nilai semua tugas” dan penilai tugas ini.", 403);
  }
  return { ...access, assignment, staff };
}

async function submissionFor(ctx: QueryCtx, id: string) {
  const [submission] = await ctx.db.select().from(assignmentSubmissions).where(eq(assignmentSubmissions.id, id));
  if (!submission) throw new ApiError("NOT_FOUND", "Kiriman tidak ditemukan.", 404);
  return submission;
}

export const submissions = query({
  args: t.Object({ id: t.String(), search: t.String(), review: t.Union(submissionFilters.map((value) => t.Literal(value))), page: t.Number(), pageSize: t.Number() }),
  handler: async (ctx, { id, search, review, page, pageSize }) => {
    const { assignment, staff } = await requireReviewer(ctx, id);
    const all = (await submissionsOf(ctx, id)).reverse();
    const term = search.trim().slice(0, 80);
    const lookup = nameSearch(term)?.(memberProfiles.fullName);
    const profiles = lookup ? await ctx.db.select({ ownerId: memberProfiles.ownerId }).from(memberProfiles)
      .where(lookup.match).orderBy(desc(lookup.rank), desc(memberProfiles.creationTime), desc(memberProfiles.id)).limit(256) : [];
    const named = term ? new Set(profiles.map((row) => row.ownerId)) : null;
    const found = named ? all.filter((submission) => named.has(submission.ownerId)) : all;
    const counts: Record<SubmissionFilter, number> = { all: found.length, waiting: 0, reviewed: 0, revision: 0 };
    for (const submission of found) counts[submissionState(submission)]++;
    const matching = review === "all" ? found : found.filter((submission) => submissionState(submission) === review);
    const slice = pageSlice(matching.length, page, pageSize);
    return {
      rows: await Promise.all(matching.slice(slice.start, slice.end).map(async (submission) => {
        const [who, files, reviewed] = await Promise.all([nameOf(ctx, submission.ownerId), attachedFiles(ctx, submission.id), reviewView(ctx, submission)]);
        return {
          id: submission.id, revision: submission.revision, answer: submission.answer, answerDoc: submission.answerDoc ?? null, submittedAt: submission.submittedAt, late: isLate(submission.submittedAt, assignment.dueAt),
          ...who, email: staff ? who.email : "", ...reviewed,
          files: await Promise.all(files.map((file) => fileView(ctx, file))),
        };
      })),
      total: matching.length, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount, counts,
      submitted: all.length, late: all.filter((submission) => isLate(submission.submittedAt, assignment.dueAt)).length,
    };
  },
});

/** One page of the CSV export: what the staff list shows, without answers or file URLs. Emails are included for `members.export` only, since the file leaves the dashboard. */
export const exportPage = query({
  args: t.Object({ id: t.String(), paginationOpts }),
  handler: async (ctx, { id, paginationOpts }) => {
    const { assignment, ...access } = await requireReviewer(ctx, id);
    const includesEmail = access.permissions.has("members.export");
    const { cursor, numItems } = paginationOpts;
    const key = pageKey(cursor);
    const start = key ? after([assignmentSubmissions.submittedAt, assignmentSubmissions.creationTime, assignmentSubmissions.id], key, "asc") : undefined;
    const rows = await ctx.db.select().from(assignmentSubmissions).where(and(eq(assignmentSubmissions.assignmentId, id), start))
      .orderBy(assignmentSubmissions.submittedAt, assignmentSubmissions.creationTime, assignmentSubmissions.id).limit(pageLimit(numItems));
    const result = toPage(rows, numItems, (row) => [row.submittedAt, row.creationTime, row.id]);
    return {
      ...result, includesEmail,
      page: await Promise.all(result.page.map(async (submission) => {
        const [who, files, review] = await Promise.all([nameOf(ctx, submission.ownerId), attachedFiles(ctx, submission.id), reviewView(ctx, submission)]);
        return {
          name: who.name, email: includesEmail ? who.email : "", campus: who.campus,
          submittedAt: submission.submittedAt, late: isLate(submission.submittedAt, assignment.dueAt), ...review, fileNames: files.map((file) => file.name),
        };
      })),
    };
  },
});
function feedbackOf(text: string, json: string | undefined) {
  const rich = json === undefined ? undefined : richField(json);
  if (rich === null) throw new ApiError("VALIDATION", "Format umpan balik tidak dikenali. Muat ulang halaman, lalu coba lagi.");
  const feedback = rich ? rich.text : text.trim();
  if ((rich?.length ?? feedback.length) > assignmentLimits.feedback) throw new ApiError("VALIDATION", `Umpan balik maksimal ${assignmentLimits.feedback} karakter.`);
  return { feedback, feedbackDoc: rich?.json };
}

/** Score and/or feedback for one submission. The latest review is kept on the submission; every review is kept in submissionReviews. */
export const review = mutation({
  // With a rubric, `points` (one per criterion, in order) is the way to score: they are stored with their criteria as `breakdown` and `score` becomes their sum. Without one, `score` is given directly.
  args: t.Object({ submissionId: t.String(), submissionRevision: t.Number(), score: t.Optional(t.Number()), points: t.Optional(t.Array(t.Number())), feedback: t.String(), feedbackDoc: t.Optional(t.String()) }),
  handler: async (ctx, args) => {
    const submission = await submissionFor(ctx, args.submissionId);
    const { user, assignment } = await requireReviewer(ctx, submission.assignmentId);
    // The reviewer graded what they saw; a resubmission since then needs a fresh look, not a silent overwrite.
    if (submission.revision !== args.submissionRevision) throw new ApiError("CONFLICT", "Member memperbarui kirimannya setelah halaman ini dimuat. Muat ulang untuk menilai versi terbaru.", 409);
    const { feedback, feedbackDoc } = feedbackOf(args.feedback, args.feedbackDoc);
    const maxScore = assignmentMaxScore({ maxScore: assignment.maxScore ?? undefined });
    let score = args.score;
    let breakdown: RubricScore[] | undefined;
    const rubric = assignment.rubric ?? [];
    if (rubric.length) {
      if (args.points !== undefined) {
        if (args.points.length !== rubric.length) throw new ApiError("CONFLICT", `Rubrik tugas ini punya ${rubric.length} kriteria. Muat ulang halaman untuk memakai rubrik terbaru.`, 409);
        breakdown = args.points.map((points, index) => {
          const criterion = rubric[index];
          if (!Number.isInteger(points) || points < 0 || points > criterion.max) throw new ApiError("VALIDATION", `Poin "${criterion.name}" harus bilangan bulat 0 sampai ${criterion.max}.`);
          return { ...criterion, points };
        });
        score = breakdown.reduce((sum, entry) => sum + entry.points, 0);
      } else if (args.score !== undefined) {
        throw new ApiError("VALIDATION", "Tugas ini memakai rubrik. Isi poin tiap kriteria, bukan satu nilai total.");
      }
    } else if (args.points !== undefined) {
      // The rubric was removed after the reviewer loaded the page.
      throw new ApiError("CONFLICT", "Tugas ini tidak lagi memakai rubrik. Muat ulang halaman untuk memakai versi terbaru.", 409);
    }
    if (score !== undefined && (!Number.isInteger(score) || score < 0 || score > maxScore)) throw new ApiError("VALIDATION", `Nilai harus bilangan bulat 0 sampai ${maxScore}.`);
    if (score === undefined && !feedback) throw new ApiError("VALIDATION", "Isi nilai, umpan balik, atau keduanya.");
    const now = Date.now();
    await ctx.db.update(assignmentSubmissions).set({ score: score ?? null, breakdown: breakdown ?? null, feedback: feedback || null, feedbackDoc: feedbackDoc ?? null, reviewedAt: now, reviewedBy: user.id }).where(eq(assignmentSubmissions.id, submission.id));
    await ctx.db.insert(submissionReviews).values({ submissionId: submission.id, assignmentId: assignment.id, reviewerId: user.id, score, breakdown, feedback, feedbackDoc, createdAt: now });
    return null;
  },
});

/** Asks one member to revise their submission, with a note. Their form reopens, even after the assignment is closed, until they resubmit. */
export const requestRevision = mutation({
  // `noteDoc` is the note's rich-text JSON (#288), as `feedbackDoc` on review.
  args: t.Object({ submissionId: t.String(), submissionRevision: t.Number(), note: t.String(), noteDoc: t.Optional(t.String()) }),
  handler: async (ctx, args) => {
    const submission = await submissionFor(ctx, args.submissionId);
    const { user } = await requireReviewer(ctx, submission.assignmentId);
    if (submission.revision !== args.submissionRevision) throw new ApiError("CONFLICT", "Member memperbarui kirimannya setelah halaman ini dimuat. Muat ulang untuk melihat versi terbaru.", 409);
    const { feedback: note, feedbackDoc } = feedbackOf(args.note, args.noteDoc);
    if (!note) throw new ApiError("VALIDATION", "Tulis apa yang perlu direvisi di kolom umpan balik.");
    const now = Date.now();
    // The score, if any, stays until the revision is reviewed.
    await ctx.db.update(assignmentSubmissions).set({ feedback: note, feedbackDoc: feedbackDoc ?? null, reviewedAt: now, reviewedBy: user.id, revisionRequestedAt: now }).where(eq(assignmentSubmissions.id, submission.id));
    await ctx.db.insert(submissionReviews).values({ submissionId: submission.id, assignmentId: submission.assignmentId, reviewerId: user.id, score: submission.score, breakdown: submission.breakdown, feedback: note, feedbackDoc, revisionRequested: true, createdAt: now });
    return null;
  },
});

/** Withdraws a revision request that the member has not answered yet. */
export const cancelRevision = mutation({
  args: t.Object({ submissionId: t.String() }),
  handler: async (ctx, { submissionId }) => {
    const submission = await submissionFor(ctx, submissionId);
    await requireReviewer(ctx, submission.assignmentId);
    if (submission.revisionRequestedAt) await ctx.db.update(assignmentSubmissions).set({ revisionRequestedAt: null }).where(eq(assignmentSubmissions.id, submission.id));
    return null;
  },
});

type Missing = { key: string; ownerId: string | null; name: string; email: string; campus: string; unclaimed: boolean };

/**
 * Who is expected to submit and has not, by name. A community task expects active, onboarded members of its audience. A
 * cohort task counts from the roster: its roles' active participants, including those who have not signed in yet
 * (`unclaimed`, shown as "Belum masuk"), with the roster's email. Owners, accounts whose roles set or review every task, and
 * this assignment's reviewers are not expected to submit, so they are left out of both counts. Owners come from the
 * allowlist (`ownerIds`), so no member's sign-in account is read here; a community member's email is left for the caller.
 */
async function missingOf(ctx: QueryCtx, assignment: typeof assignments.$inferSelect) {
  // A flag task is solved, not submitted; staff see its solves instead (#240).
  if (assignment.kind === "flag") return { active: 0, missing: [] as Missing[] };
  // Those who set or review every task are not expected to hand one in.
  const [aboveTasks, owners, submissions] = await Promise.all([holdersOf(ctx, everyTask), ownerIds(ctx), submissionsOf(ctx, assignment.id)]);
  // This assignment's reviewers judge it rather than submit to it.
  const reviewers = new Set(assignment.reviewers ?? []);
  const submitted = new Set(submissions.map((item) => item.ownerId));
  const missing: Missing[] = [];
  let active = 0;
  const cohortId = assignment.cohortId;
  if (cohortId) {
    const rows = await ctx.db.select({ row: enrolments, profile: memberProfiles }).from(enrolments)
      .leftJoin(memberProfiles, eq(memberProfiles.ownerId, enrolments.ownerId))
      .where(and(eq(enrolments.cohortId, cohortId), eq(enrolments.status, "active"))).orderBy(enrolments.email);
    for (const { row, profile } of rows) {
      if (!inCohortRoles({ cohortRoles: assignment.cohortRoles ?? undefined }, row.role) || (row.ownerId && reviewers.has(row.ownerId))) continue;
      if (profile?.deactivatedAt) continue;
      active++;
      if (row.ownerId && submitted.has(row.ownerId)) continue;
      missing.push({ key: row.id, ownerId: row.ownerId ?? null, name: profile?.fullName || row.name, email: row.email, campus: profile?.campus ?? "", unclaimed: !row.ownerId });
    }
  } else {
    const profiles = await ctx.db.select().from(memberProfiles).where(gt(memberProfiles.completedAt, 0));
    for (const profile of profiles) {
      if (profile.deactivatedAt || owners.has(profile.ownerId) || aboveTasks(profile.ownerId, profile) || reviewers.has(profile.ownerId) || !inAudience({ audience: assignment.audience ?? undefined }, profile.memberType ?? undefined)) continue;
      active++;
      if (!submitted.has(profile.ownerId)) missing.push({ key: profile.ownerId, ownerId: profile.ownerId, name: profile.fullName, email: "", campus: profile.campus, unclaimed: false });
    }
  }
  missing.sort((a, b) => a.name.localeCompare(b.name, "id"));
  return { active, missing };
}

/** These rows' emails for `assignments.review`, from the roster or in one call to the auth component; none for others. */
async function withEmails(ctx: QueryCtx, rows: Missing[], staff: boolean) {
  const ids = staff ? rows.flatMap((row) => !row.email && row.ownerId ? [row.ownerId] : []) : [];
  const users = ids.length ? await ctx.db.select({ id: authUser.id, email: authUser.email }).from(authUser).where(inArray(authUser.id, ids)) : [];
  const emails = new Map(users.map(({ id, email }) => [id, email]));
  return rows.map(({ ownerId, ...row }) => ({ ...row, email: staff ? row.email || emails.get(ownerId ?? "") || "" : "" }));
}

/**
 * Who has not submitted (`missingOf`), a page at a time (#685), with each row's email for `assignments.review` only, read
 * for the page's rows.
 */
export const missing = query({
  args: t.Object({ id: t.String(), page: t.Number(), pageSize: t.Number() }),
  handler: async (ctx, { id, page, pageSize }) => {
    const { staff, assignment } = await requireReviewer(ctx, id);
    const { active, missing } = await missingOf(ctx, assignment);
    const slice = pageSlice(missing.length, page, pageSize);
    return {
      active, submitted: active - missing.length, total: missing.length, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount,
      rows: await withEmails(ctx, missing.slice(slice.start, slice.end), staff),
    };
  },
});

/** Everyone who has not submitted, by name, as "Salin daftar" copies them: with emails for `assignments.review` only. */
export const missingContacts = query({
  args: t.Object({ id: t.String() }),
  handler: async (ctx, { id }) => {
    const { staff, assignment } = await requireReviewer(ctx, id);
    return (await withEmails(ctx, (await missingOf(ctx, assignment)).missing, staff)).map(({ name, email }) => ({ name, email }));
  },
});

const detail = { tags: ["Assignments"] };
export const assignmentsRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/assignments" })
  .post("/missing", serve(deps, missing), { body: missing.args, detail })
  .post("/missingContacts", serve(deps, missingContacts), { body: missingContacts.args, detail })
  .post("/submissions", serve(deps, submissions), { body: submissions.args, detail })
  .post("/exportPage", serve(deps, exportPage), { body: exportPage.args, detail })
  .post("/review", serve(deps, review), { body: review.args, detail })
  .post("/requestRevision", serve(deps, requestRevision), { body: requestRevision.args, detail })
  .post("/cancelRevision", serve(deps, cancelRevision), { body: cancelRevision.args, detail })
  .post("/staffList", serve(deps, staffList), { body: staffList.args, detail })
  .post("/adminList", serve(deps, adminList), { body: adminList.args, detail })
  .post("/setReviewer", serve(deps, setReviewer), { body: setReviewer.args, detail })
  .post("/reviewerOptions", serve(deps, reviewerOptions), { body: reviewerOptions.args, detail })
  .post("/reviewing", serve(deps, reviewing), { body: reviewing.args, detail })
  .post("/generateUploadUrl", serve(deps, generateUploadUrl), { body: generateUploadUrl.args, detail })
  .post("/attachFile", serve(deps, attachFile), { body: attachFile.args, detail })
  .post("/removeFile", serve(deps, removeFile), { body: removeFile.args, detail })
  .post("/submit", serve(deps, submit), { body: submit.args, detail })
  .post("/list", serve(deps, list), { body: list.args, detail })
  .post("/mine", serve(deps, mine), { body: mine.args, detail })
  .post("/get", serve(deps, get), { body: get.args, detail })
  .post("/slugPreview", serve(deps, slugPreview), { body: slugPreview.args, detail })
  .post("/create", serve(deps, create), { body: create.args, detail })
  .post("/update", serve(deps, update), { body: update.args, detail })
  .post("/setStatus", serve(deps, setStatus), { body: setStatus.args, detail })
  .post("/remove", serve(deps, remove), { body: remove.args, detail })
  .post("/submitFlag", serve(deps, submitFlag), { body: submitFlag.args, detail })
  .post("/openTutorial", serve(deps, openTutorial), { body: openTutorial.args, detail });
