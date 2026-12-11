import { and, count, desc, eq, isNull, or } from "drizzle-orm";
import { Elysia, t } from "elysia";
import { catalystCohort, normalizeCohort, normalizeEmail, validateCohort, type CohortValues } from "../../../packages/shared/src/lib/cohort";
import { assignments, cohortMentors, cohorts, enrolments } from "../../db/schema/programs";
import { ApiError, mutation, query, type QueryCtx } from "../../functions";
import { type RouteDeps, serve } from "../../routes";
import { requirePermission, shownAccess } from "../access/permissions";

// Cohort definitions, invitations and claims, from convex/cohorts.ts.
const cohortRole = t.Object({ key: t.String(), name: t.String() });
const cohortStatus = t.Union([t.Literal("setup"), t.Literal("active"), t.Literal("ended")]);
const cohortInput = t.Object({ slug: t.String(), name: t.String(), roles: t.Array(cohortRole), attendanceTarget: t.Optional(t.Number()) });

function notFound(): never { throw new ApiError("NOT_FOUND", "Cohort tidak ditemukan.", 404); }

function cleanCohort(values: CohortValues) {
  const clean = normalizeCohort(values);
  const errors = validateCohort(clean);
  if (Object.keys(errors).length) throw new ApiError("VALIDATION", "Lengkapi isian yang ditandai.", 400, errors);
  return clean;
}

async function bySlug({ db }: QueryCtx, slug: string) {
  const [cohort] = await db.select().from(cohorts).where(eq(cohorts.slug, slug)).limit(1);
  return cohort;
}

async function checkSlug(ctx: QueryCtx, slug: string, id?: string) {
  const existing = await bySlug(ctx, slug);
  if (existing && existing.id !== id) {
    const message = "Slug ini sudah dipakai cohort lain.";
    throw new ApiError("VALIDATION", message, 400, { slug: message });
  }
}

async function insertCohort({ db }: QueryCtx, values: CohortValues, createdBy: string) {
  const now = Date.now();
  const [row] = await db.insert(cohorts).values({ ...values, status: "setup", createdBy, createdAt: now, updatedAt: now }).returning({ id: cohorts.id });
  return row.id;
}

export const create = mutation({
  args: t.Object({ values: cohortInput }),
  handler: async (ctx, { values }) => {
    const { user } = await requirePermission(ctx, "programs.manage");
    const clean = cleanCohort(values);
    await checkSlug(ctx, clean.slug);
    return insertCohort(ctx, clean, user.id);
  },
});

export const update = mutation({
  args: t.Object({ id: t.String(), values: cohortInput, status: cohortStatus }),
  handler: async (ctx, { id, values, status }) => {
    await requirePermission(ctx, "programs.manage");
    const [cohort] = await ctx.db.select().from(cohorts).where(eq(cohorts.id, id));
    if (!cohort) notFound();
    const clean = cleanCohort(values);
    await checkSlug(ctx, clean.slug, id);
    // A renamed role keeps its key. Check all removed keys against the three kinds of references.
    const kept = new Set(clean.roles.map((role) => role.key));
    const removed = cohort.roles.filter((role) => !kept.has(role.key));
    if (removed.length) {
      const [participants, mentors, tasks] = await Promise.all([
        ctx.db.selectDistinct({ role: enrolments.role }).from(enrolments).where(eq(enrolments.cohortId, id)),
        ctx.db.selectDistinct({ role: cohortMentors.role }).from(cohortMentors).where(eq(cohortMentors.cohortId, id)),
        ctx.db.select({ roles: assignments.cohortRoles }).from(assignments).where(eq(assignments.cohortId, id)),
      ]);
      const used = new Set([...participants, ...mentors].map(({ role }) => role).concat(tasks.flatMap((task) => task.roles ?? [])));
      for (const { key, name } of removed) {
        if (used.has(key)) throw new ApiError("VALIDATION", `Peran ${name} masih dipakai peserta, mentor, atau tugas.`, 400, { roles: `Peran ${name} masih dipakai.` });
      }
    }
    await ctx.db.update(cohorts).set({ ...clean, attendanceTarget: clean.attendanceTarget ?? null, status, updatedAt: Date.now() }).where(eq(cohorts.id, id));
    return null;
  },
});

export const seedCatalyst = mutation({
  internal: true,
  args: t.Object({}),
  handler: async (ctx) => (await bySlug(ctx, catalystCohort.slug))?.id ?? insertCohort(ctx, catalystCohort, "seed"),
});

export const list = query({
  args: t.Object({}),
  handler: async (ctx) => {
    await requirePermission(ctx, "programs.view");
    const all = await ctx.db.select({
      id: cohorts.id, name: cohorts.name, slug: cohorts.slug, roles: cohorts.roles, status: cohorts.status,
    }).from(cohorts).orderBy(desc(cohorts.creationTime), desc(cohorts.id));
    const counts = await ctx.db.select({
      id: enrolments.cohortId, status: enrolments.status, total: count(), claimed: count(enrolments.ownerId),
    }).from(enrolments).groupBy(enrolments.cohortId, enrolments.status);
    const active = new Map(counts.filter((row) => row.status === "active").map((row) => [row.id, row]));
    const withdrawn = new Map(counts.filter((row) => row.status === "withdrawn").map((row) => [row.id, row.total]));
    return all.map((row) => ({
      ...row, active: active.get(row.id)?.total ?? 0, claimed: active.get(row.id)?.claimed ?? 0, withdrawn: withdrawn.get(row.id) ?? 0,
    }));
  },
});

// Both calls run during onboarding. A verified account can see and claim only invitations for its own address.
export const claimMine = mutation({
  args: t.Object({}),
  handler: async (ctx) => {
    const user = (await shownAccess(ctx))?.user;
    if (!user?.emailVerified) return 0;
    const rows = await ctx.db.update(enrolments).set({ ownerId: user.id, claimedAt: Date.now() })
      .where(and(eq(enrolments.email, normalizeEmail(user.email)), isNull(enrolments.ownerId))).returning({ id: enrolments.id });
    return rows.length;
  },
});

export const myInvitation = query({
  args: t.Object({}),
  handler: async (ctx) => {
    const user = (await shownAccess(ctx))?.user;
    if (!user?.emailVerified) return null;
    const [row] = await ctx.db.select({ cohort: cohorts.name, roles: cohorts.roles, role: enrolments.role }).from(enrolments)
      .innerJoin(cohorts, eq(cohorts.id, enrolments.cohortId)).where(and(
        eq(enrolments.email, normalizeEmail(user.email)), eq(enrolments.status, "active"),
        or(isNull(enrolments.ownerId), eq(enrolments.ownerId, user.id)),
      )).orderBy(enrolments.creationTime, enrolments.id).limit(1);
    return row ? { cohort: row.cohort, role: row.roles.find((role) => role.key === row.role)?.name ?? row.role } : null;
  },
});

const detail = { tags: ["Cohorts"] };
export const cohortsRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/cohorts" })
  .post("/list", serve(deps, list), { body: list.args, detail })
  .post("/create", serve(deps, create), { body: create.args, detail })
  .post("/update", serve(deps, update), { body: update.args, detail })
  .post("/claimMine", serve(deps, claimMine), { body: claimMine.args, detail })
  .post("/myInvitation", serve(deps, myInvitation), { body: myInvitation.args, detail });
