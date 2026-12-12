import { and, count, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { Elysia, t } from "elysia";
import { catalystCohort, inCohortRoles, normalizeCohort, normalizeEmail, normalizeTeamName, teamNameProblem, validateCohort, type CohortValues } from "../../../packages/shared/src/lib/cohort";
import { importBatch, importLimits, isEmail } from "../../../packages/shared/src/lib/enrolment-import";
import { pageSlice } from "../../../packages/shared/src/lib/member-table";
import { authUser } from "../../db/schema/auth";
import { memberProfiles } from "../../db/schema/members";
import { nameSearch } from "../../db/search";
import { logAccess } from "../access/access-log";
import { isLate } from "../../../packages/shared/src/lib/assignment";
import { assignments, assignmentSubmissions, flagSolves, cohortMentors, cohorts, enrolments, teams } from "../../db/schema/programs";
import { ApiError, mutation, query, type QueryCtx } from "../../functions";
import { type RouteDeps, serve } from "../../routes";
import { memberOptions } from "../members/options";
import { accountAccess, requireMember, requirePermission, shownAccess } from "../access/permissions";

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
    const [row] = await ctx.db.select({ cohort: { name: cohorts.name, roles: cohorts.roles }, role: enrolments.role }).from(enrolments)
      .leftJoin(cohorts, eq(cohorts.id, enrolments.cohortId)).where(and(
        eq(enrolments.email, normalizeEmail(user.email)), eq(enrolments.status, "active"),
        or(isNull(enrolments.ownerId), eq(enrolments.ownerId, user.id)),
      )).orderBy(enrolments.creationTime, enrolments.id).limit(1);
    return row?.cohort ? { cohort: row.cohort.name, role: row.cohort.roles.find((role) => role.key === row.role)?.name ?? row.role } : null;
  },
});

function invalid(message: string): never { throw new ApiError("VALIDATION", message); }

async function enrolmentFor({ db }: QueryCtx, id: string) {
  const [enrolment] = await db.select().from(enrolments).where(eq(enrolments.id, id));
  if (!enrolment) throw new ApiError("NOT_FOUND", "Peserta tidak ditemukan.", 404);
  const [cohort] = await db.select().from(cohorts).where(eq(cohorts.id, enrolment.cohortId));
  if (!cohort) notFound();
  return { enrolment, cohort };
}

const enrolled = ({ db }: QueryCtx, cohortId: string) =>
  db.select().from(enrolments).where(eq(enrolments.cohortId, cohortId)).orderBy(enrolments.email, enrolments.creationTime, enrolments.id);
const teamsOf = ({ db }: QueryCtx, cohortId: string) =>
  db.select().from(teams).where(eq(teams.cohortId, cohortId)).orderBy(teams.creationTime, teams.id);

async function profilesOf({ db }: QueryCtx, rows: { ownerId: string | null }[]) {
  const ids = rows.flatMap((row) => row.ownerId ? [row.ownerId] : []);
  const profiles = await db.select({ id: memberProfiles.ownerId, fullName: memberProfiles.fullName, campus: memberProfiles.campus })
    .from(memberProfiles).where(inArray(memberProfiles.ownerId, ids));
  return new Map(profiles.map((row) => [row.id, row]));
}

async function namedOwners({ db }: QueryCtx, term: string) {
  const named = nameSearch(term);
  if (!named) return new Set<string>();
  const { match, rank } = named(memberProfiles.fullName);
  const rows = await db.select({ id: memberProfiles.ownerId }).from(memberProfiles).where(match)
    .orderBy(desc(rank), desc(memberProfiles.creationTime), desc(memberProfiles.id)).limit(256);
  return new Set(rows.map((row) => row.id));
}

export const roster = query({
  args: t.Object({ slug: t.String() }),
  handler: async (ctx, { slug }) => {
    await requirePermission(ctx, "programs.view");
    const cohort = await bySlug(ctx, slug);
    if (!cohort) return null;
    const { id, name, status, roles } = cohort;
    const rows = await enrolled(ctx, id);
    const active = rows.filter((row) => row.status === "active");
    const mentors = await ctx.db.select({
      id: cohortMentors.id, ownerId: cohortMentors.ownerId, role: cohortMentors.role, profile: memberProfiles.fullName, user: authUser.name, disabled: memberProfiles.deactivatedAt,
    }).from(cohortMentors).leftJoin(memberProfiles, eq(memberProfiles.ownerId, cohortMentors.ownerId))
      .leftJoin(authUser, eq(authUser.id, cohortMentors.ownerId)).where(eq(cohortMentors.cohortId, id))
      .orderBy(cohortMentors.role, cohortMentors.creationTime, cohortMentors.id);
    return {
      cohort: { id, slug, name, status, roles },
      teams: (await teamsOf(ctx, id)).map(({ id, name }) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, "id", { numeric: true })),
      mentors: mentors.map(({ id, ownerId, role, profile, user, disabled }) => ({ id, ownerId, role, name: profile || user || "Member", active: !disabled })),
      counts: { participants: rows.length, active: active.length, claimed: active.filter((row) => row.ownerId).length },
    };
  },
});

const participantStatus = t.Union([t.Literal("all"), t.Literal("claimed"), t.Literal("unclaimed"), t.Literal("withdrawn")]);

/**
 * One page of a cohort's participants for staff (#685), by the form's name, with each signed-in participant's profile
 * name and campus. `role` is a role's key or "all"; `status` is signed in, not yet, or withdrawn; `team` "none" keeps
 * the active participants without a team. The search reads the form's name and the email, and the profile name through
 * the profiles' search index. `counts` gives each role's number after the search, status and team, and `all` their sum.
 * A cohort has a few hundred participants, so they are one read; profiles are read for the page only.
 */
export const participants = query({
  args: t.Object({
    cohortId: t.String(), search: t.String(), role: t.String(), status: participantStatus, team: t.Union([t.Literal("all"), t.Literal("none")]),
    page: t.Number(), pageSize: t.Number(),
  }),
  handler: async (ctx, { cohortId, search, role, status, team, page, pageSize }) => {
    await requirePermission(ctx, "programs.view");
    const [cohort] = await ctx.db.select().from(cohorts).where(eq(cohorts.id, cohortId));
    if (!cohort) notFound();
    const [rows, teams] = await Promise.all([
      enrolled(ctx, cohortId),
      teamsOf(ctx, cohortId),
    ]);
    const teamIds = new Set<string>(teams.map((row) => row.id));
    const term = search.trim().slice(0, 80), lower = term.toLowerCase();
    const named = term ? await namedOwners(ctx, term) : null;
    const statusOf = (row: typeof enrolments.$inferSelect) => row.status === "withdrawn" ? "withdrawn" : row.ownerId ? "claimed" : "unclaimed";
    const found = rows.filter((row) => (status === "all" || statusOf(row) === status)
      && (team === "all" || (row.status === "active" && !(row.teamId && teamIds.has(row.teamId))))
      && (!named || named.has(row.ownerId ?? "") || row.name.toLowerCase().includes(lower) || row.email.includes(lower)));
    const counts: Record<string, number> = { all: found.length, ...Object.fromEntries(cohort.roles.map((item) => [item.key, 0])) };
    for (const row of found) if (row.role in counts && row.role !== "all") counts[row.role] += 1;
    const shown = (role === "all" ? found : found.filter((row) => row.role === role))
      .sort((a, b) => a.name.localeCompare(b.name, "id") || a.email.localeCompare(b.email));
    const slice = pageSlice(shown.length, page, pageSize);
    const items = shown.slice(slice.start, slice.end);
    const profiles = await profilesOf(ctx, items);
    return {
      rows: items.map((row) => {
        const profile = row.ownerId ? profiles.get(row.ownerId) : null;
        return {
          id: row.id, email: row.email, name: row.name, role: row.role, status: row.status, ownerId: row.ownerId ?? null, claimedAt: row.claimedAt ?? null,
          teamId: row.teamId ?? null, importedAt: row.importedAt, fullName: profile?.fullName ?? null, campus: profile?.campus ?? null,
        };
      }),
      counts, total: shown.length, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount,
    };
  },
});

/** Every participant's email, form name and role, for planning an import against the cohort (#685). */
export const importRoster = query({
  args: t.Object({ cohortId: t.String() }),
  handler: async (ctx, { cohortId }) => {
    await requirePermission(ctx, "programs.manage");
    const rows = await enrolled(ctx, cohortId);
    return rows.map((row) => ({ email: row.email, name: row.name, role: row.role }));
  },
});

/**
 * Adds or updates participants from the oprec results, matched by email: a new email is added (and linked at once if
 * that account already exists), a known one gets the name and role from the file. Status is never changed by an import,
 * so a withdrawn participant stays withdrawn. Role changes go to the access log.
 */
export const importEnrolments = mutation({
  args: t.Object({ cohortId: t.String(), rows: t.Array(t.Object({ email: t.String(), name: t.String(), role: t.String() })) }),
  handler: async (ctx, { cohortId, rows }) => {
    const { user } = await requirePermission(ctx, "programs.manage");
    const [cohort] = await ctx.db.select().from(cohorts).where(eq(cohorts.id, cohortId));
    if (!cohort) notFound();
    if (rows.length > importBatch) invalid(`Maksimal ${importBatch} baris sekali kirim.`);
    const keys = new Set(cohort.roles.map((role) => role.key));
    const seen = new Set<string>();
    const clean = rows.map((row) => {
      const email = normalizeEmail(row.email);
      const name = row.name.replace(/\s+/g, " ").trim();
      if (!isEmail(email)) invalid(`Email “${email}” tidak valid.`);
      if (seen.has(email)) invalid(`Email ${email} muncul lebih dari sekali.`);
      if (!name || name.length > importLimits.name) invalid(`Nama untuk ${email} kosong atau terlalu panjang.`);
      if (!keys.has(row.role)) invalid(`Peran “${row.role}” tidak ada di ${cohort.name}.`);
      seen.add(email);
      return { email, name, role: row.role };
    });
    const now = Date.now();
    const result = { added: 0, updated: 0, unchanged: 0, linked: 0 };
    const emails = [...seen];
    const current = await ctx.db.select().from(enrolments).where(and(eq(enrolments.cohortId, cohortId), inArray(enrolments.email, emails)));
    const byEmail = new Map(current.map((row) => [row.email, row]));
    const users = await ctx.db.select({ id: authUser.id, email: authUser.email }).from(authUser)
      .where(and(eq(authUser.emailVerified, true), inArray(authUser.email, emails)));
    const verified = new Map(users.map((row) => [row.email, row.id]));
    const added: (typeof enrolments.$inferInsert)[] = [];
    for (const row of clean) {
      const existing = byEmail.get(row.email);
      if (existing) {
        if (existing.name === row.name && existing.role === row.role) { result.unchanged++; continue; }
        await ctx.db.update(enrolments).set({ name: row.name, role: row.role }).where(eq(enrolments.id, existing.id));
        if (existing.role !== row.role) await logAccess(ctx, { actorId: user.id, targetId: existing.ownerId ?? "", change: "enrolmentRole", from: existing.role, to: row.role, cohortId, enrolmentId: existing.id });
        result.updated++;
        continue;
      }
      const ownerId = verified.get(row.email);
      added.push({ cohortId, ...row, status: "active", importedAt: now, importedBy: user.id, ...(ownerId ? { ownerId, claimedAt: now } : {}) });
      result.added++;
      if (ownerId) result.linked++;
    }
    if (added.length) await ctx.db.insert(enrolments).values(added);
    return result;
  },
});

export const setRole = mutation({
  args: t.Object({ id: t.String(), role: t.String() }),
  handler: async (ctx, { id, role }) => {
    const { user } = await requirePermission(ctx, "programs.manage");
    const { enrolment, cohort } = await enrolmentFor(ctx, id);
    if (!cohort.roles.some((item) => item.key === role)) invalid(`Peran “${role}” tidak ada di ${cohort.name}.`);
    if (enrolment.role === role) return null;
    await ctx.db.update(enrolments).set({ role }).where(eq(enrolments.id, id));
    await logAccess(ctx, { actorId: user.id, targetId: enrolment.ownerId ?? "", change: "enrolmentRole", from: enrolment.role, to: role, cohortId: cohort.id, enrolmentId: id });
    return null;
  },
});

/** Withdraws a participant (their row and submissions stay; cohort assignments no longer reach them) or brings them back. */
export const setStatus = mutation({
  args: t.Object({ id: t.String(), status: t.Union([t.Literal("active"), t.Literal("withdrawn")]) }),
  handler: async (ctx, { id, status }) => {
    const { user } = await requirePermission(ctx, "programs.manage");
    const { enrolment, cohort } = await enrolmentFor(ctx, id);
    if (enrolment.status === status) return null;
    await ctx.db.update(enrolments).set(status === "withdrawn" ? { status, withdrawnAt: Date.now(), withdrawnBy: user.id } : { status, withdrawnAt: null, withdrawnBy: null }).where(eq(enrolments.id, id));
    await logAccess(ctx, { actorId: user.id, targetId: enrolment.ownerId ?? "", change: "enrolmentStatus", from: enrolment.status, to: status, cohortId: cohort.id, enrolmentId: id });
    return null;
  },
});

/**
 * Corrects a participant's email, e.g. when they signed in with another Gmail than the one on the form. The row is unlinked
 * from its previous account and linked to the account of the new email if it exists; otherwise it waits for that sign-in.
 */
export const setEmail = mutation({
  args: t.Object({ id: t.String(), email: t.String() }),
  handler: async (ctx, args) => {
    const { user } = await requirePermission(ctx, "programs.manage");
    const { enrolment, cohort } = await enrolmentFor(ctx, args.id);
    const email = normalizeEmail(args.email);
    if (!isEmail(email)) invalid("Isi email yang valid.");
    if (email === enrolment.email) return { linked: Boolean(enrolment.ownerId) };
    const [taken] = await ctx.db.select({ id: enrolments.id }).from(enrolments)
      .where(and(eq(enrolments.cohortId, cohort.id), eq(enrolments.email, email))).limit(1);
    if (taken) invalid(`Email ${email} sudah terdaftar di ${cohort.name}.`);
    const [account] = await ctx.db.select({ id: authUser.id }).from(authUser).where(and(eq(authUser.email, email), eq(authUser.emailVerified, true)));
    const ownerId = account?.id ?? null;
    await ctx.db.update(enrolments).set({ email, ownerId, claimedAt: ownerId ? Date.now() : null }).where(eq(enrolments.id, args.id));
    await logAccess(ctx, { actorId: user.id, targetId: ownerId ?? enrolment.ownerId ?? "", change: "enrolmentEmail", from: "email", to: "email", cohortId: cohort.id, enrolmentId: args.id });
    return { linked: Boolean(ownerId) };
  },
});

/**
 * A cohort's active participants as name and email, for the chapter's member import on gdg.community.dev (Bevy). For
 * `members.export`, like the members CSV: it is personal data leaving the site. The profile name wins once a participant signed in.
 */
export const exportBevy = query({
  args: t.Object({ cohortId: t.String() }),
  handler: async (ctx, { cohortId }) => {
    await requirePermission(ctx, "members.export");
    const rows = await enrolled(ctx, cohortId);
    const active = rows.filter((row) => row.status === "active");
    const profiles = await profilesOf(ctx, active);
    return active.map(({ ownerId, name, email }) => ({ email, name: (ownerId && profiles.get(ownerId)?.fullName) || name }));
  },
});

/**
 * One page of a cohort's teams for staff (#787), by name, each with its active members by name (the profile name once
 * signed in) and role, without emails. `unassigned` is every active participant without a team, by the name on their
 * form, for adding to a team; `assigned` counts those with one. Teams and enrolments are one range each, and profiles
 * are read for the page's members only.
 */
export const teamList = query({
  args: t.Object({ cohortId: t.String(), page: t.Number(), pageSize: t.Number() }),
  handler: async (ctx, { cohortId, page, pageSize }) => {
    await requirePermission(ctx, "programs.view");
    const [teams, enrolments] = await Promise.all([
      teamsOf(ctx, cohortId),
      enrolled(ctx, cohortId),
    ]);
    teams.sort((a, b) => a.name.localeCompare(b.name, "id", { numeric: true }));
    const known = new Set<string>(teams.map((team) => team.id));
    const active = enrolments.filter((row) => row.status === "active");
    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, "id");
    const unassigned = active.filter((row) => !row.teamId || !known.has(row.teamId)).map((row) => ({ id: row.id, name: row.name, role: row.role })).sort(byName);
    const slice = pageSlice(teams.length, page, pageSize);
    const shown = teams.slice(slice.start, slice.end);
    const ids = new Set(shown.map((row) => row.id));
    const profiles = await profilesOf(ctx, active.filter((row) => row.teamId && ids.has(row.teamId)));
    const rows = shown.map((team) => ({
      id: team.id, name: team.name,
      members: active.filter((row) => row.teamId === team.id).map(({ id, role, name, ownerId }) =>
        ({ id, name: (ownerId && profiles.get(ownerId)?.fullName) || name, role })).sort(byName),
    }));
    return { rows, unassigned, active: active.length, assigned: active.length - unassigned.length, total: teams.length, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount };
  },
});

async function teamFor(ctx: QueryCtx, id: string) {
  const [team] = await ctx.db.select().from(teams).where(eq(teams.id, id));
  if (!team) throw new ApiError("NOT_FOUND", "Tim tidak ditemukan.", 404);
  return team;
}

/** A clean team name that no other team of the cohort uses, ignoring case. */
async function teamName(ctx: QueryCtx, cohortId: string, raw: string, id?: string) {
  const name = normalizeTeamName(raw);
  const problem = teamNameProblem(name);
  if (problem) invalid(problem);
  const teams = await teamsOf(ctx, cohortId);
  if (teams.some((team) => team.id !== id && team.name.toLowerCase() === name.toLowerCase())) invalid(`Nama tim “${name}” sudah dipakai.`);
  return name;
}

export const createTeam = mutation({
  args: t.Object({ cohortId: t.String(), name: t.String() }),
  handler: async (ctx, args) => {
    const { user } = await requirePermission(ctx, "programs.manage");
    const [cohort] = await ctx.db.select({ id: cohorts.id }).from(cohorts).where(eq(cohorts.id, args.cohortId));
    if (!cohort) notFound();
    const now = Date.now();
    const [row] = await ctx.db.insert(teams).values({ cohortId: args.cohortId, name: await teamName(ctx, args.cohortId, args.name), createdBy: user.id, createdAt: now, updatedAt: now }).returning({ id: teams.id });
    return row.id;
  },
});

export const renameTeam = mutation({
  args: t.Object({ id: t.String(), name: t.String() }),
  handler: async (ctx, args) => {
    await requirePermission(ctx, "programs.manage");
    const team = await teamFor(ctx, args.id);
    await ctx.db.update(teams).set({ name: await teamName(ctx, team.cohortId, args.name, team.id), updatedAt: Date.now() }).where(eq(teams.id, team.id));
    return null;
  },
});

/** Deletes a team; its participants stay in the cohort without a team. */
export const deleteTeam = mutation({
  args: t.Object({ id: t.String() }),
  handler: async (ctx, { id }) => {
    await requirePermission(ctx, "programs.manage");
    const team = await teamFor(ctx, id);
    await ctx.db.update(enrolments).set({ teamId: null }).where(eq(enrolments.teamId, team.id));
    await ctx.db.delete(teams).where(eq(teams.id, team.id));
    return null;
  },
});

/** Puts an active participant in a team of their cohort, moving them out of any other, or takes them out with null. */
export const setTeam = mutation({
  args: t.Object({ id: t.String(), teamId: t.Union([t.String(), t.Null()]) }),
  handler: async (ctx, args) => {
    await requirePermission(ctx, "programs.manage");
    const { enrolment, cohort } = await enrolmentFor(ctx, args.id);
    if (args.teamId === null) {
      if (enrolment.teamId) await ctx.db.update(enrolments).set({ teamId: null }).where(eq(enrolments.id, enrolment.id));
      return null;
    }
    const team = await teamFor(ctx, args.teamId);
    if (team.cohortId !== cohort.id) invalid(`Tim “${team.name}” bukan tim ${cohort.name}.`);
    if (enrolment.status !== "active") invalid("Aktifkan kembali peserta ini sebelum memasukkannya ke tim.");
    if (enrolment.teamId !== team.id) await ctx.db.update(enrolments).set({ teamId: team.id }).where(eq(enrolments.id, enrolment.id));
    return null;
  },
});

/**
 * The signed-in participant's teams: each cohort where their active enrolment has a team, with the team's name and the
 * other active members' names only (no emails, no campus). Withdrawn teammates are left out.
 */
export const myTeams = query({
  args: t.Object({}),
  handler: async (ctx) => {
    const { user } = await requireMember(ctx);
    const mine = await ctx.db.select({ row: enrolments, team: teams, cohort: cohorts }).from(enrolments)
      .innerJoin(teams, and(eq(teams.id, enrolments.teamId), eq(teams.cohortId, enrolments.cohortId)))
      .innerJoin(cohorts, eq(cohorts.id, enrolments.cohortId))
      .where(and(eq(enrolments.ownerId, user.id), eq(enrolments.status, "active")))
      .orderBy(enrolments.creationTime, enrolments.id);
    return Promise.all(mine.map(async ({ row, team, cohort }) => ({
      id: team.id, name: team.name, cohort: cohort.name, teammates: await teammatesOf(ctx, row, team.id, cohort),
    })));
  },
});

/** Only names and role labels leave this helper. */
async function teammatesOf(ctx: QueryCtx, row: typeof enrolments.$inferSelect, teamId: string, cohort: typeof cohorts.$inferSelect) {
  const results = await ctx.db.select({ id: enrolments.id, role: enrolments.role, name: enrolments.name, fullName: memberProfiles.fullName })
    .from(enrolments).leftJoin(memberProfiles, eq(memberProfiles.ownerId, enrolments.ownerId))
    .where(and(eq(enrolments.teamId, teamId), eq(enrolments.cohortId, cohort.id), eq(enrolments.status, "active")));
  return results.filter((item) => item.id !== row.id).map((item) => ({
    name: item.fullName || item.name, role: roleName(cohort, item.role),
  })).sort((a, b) => a.name.localeCompare(b.name, "id"));
}

function roleName(cohort: typeof cohorts.$inferSelect, key: string) {
  return cohort.roles.find((role) => role.key === key)?.name ?? key;
}

/** The active enrolments an account has claimed, as cohort → role, so a list of assignments is checked without a query each. */
export async function enrolledRoles(ctx: QueryCtx, ownerId: string) {
  const rows = await ctx.db.select({ cohortId: enrolments.cohortId, role: enrolments.role, status: enrolments.status }).from(enrolments).where(eq(enrolments.ownerId, ownerId));
  return new Map(rows.filter((row) => row.status === "active").map((row) => [row.cohortId, row.role]));
}

/** The roles an account mentors, per cohort. */
export async function mentoredRoles(ctx: QueryCtx, ownerId: string) {
  const rows = await ctx.db.select({ cohortId: cohortMentors.cohortId, role: cohortMentors.role }).from(cohortMentors)
    .where(eq(cohortMentors.ownerId, ownerId)).orderBy(cohortMentors.cohortId, cohortMentors.creationTime, cohortMentors.id);
  const roles = new Map<string, Set<string>>();
  for (const row of rows) roles.set(row.cohortId, (roles.get(row.cohortId) ?? new Set()).add(row.role));
  return roles;
}

/** Whether a mentor of these roles reviews the assignment: it belongs to that cohort and is for at least one of them. */
export function mentors(assignment: Pick<typeof assignments.$inferSelect, "cohortId" | "cohortRoles">, mentored: Map<string, Set<string>>) {
  const roles = assignment.cohortId && mentored.get(assignment.cohortId);
  return Boolean(roles && [...roles].some((role) => inCohortRoles({ cohortRoles: assignment.cohortRoles ?? undefined }, role)));
}

export const maxMentors = 10;

/**
 * Holders of `programs.manage` add or remove a mentor of one role, like `assignments.setReviewer`: an active, onboarded member who doesn't review every task by role
 * and not a participant of this cohort. A mentor reviews every task of the cohort that includes their role and sees that
 * role's participants by name. Both changes go to the access log.
 */
export const setMentor = mutation({
  args: t.Object({ cohortId: t.String(), ownerId: t.String(), role: t.String(), mentor: t.Boolean() }),
  handler: async (ctx, args) => {
    const { user } = await requirePermission(ctx, "programs.manage");
    const [cohort] = await ctx.db.select().from(cohorts).where(eq(cohorts.id, args.cohortId));
    if (!cohort) notFound();
    if (!cohort.roles.some((role) => role.key === args.role)) invalid(`Peran “${args.role}” tidak ada di ${cohort.name}.`);
    const rows = await ctx.db.select().from(cohortMentors)
      .where(and(eq(cohortMentors.cohortId, cohort.id), eq(cohortMentors.role, args.role)));
    const existing = rows.find((row) => row.ownerId === args.ownerId);
    const log = (from: string, to: string) => logAccess(ctx, { actorId: user.id, targetId: args.ownerId, change: "cohortMentor", from, to, cohortId: cohort.id });
    if (!args.mentor) {
      if (!existing) return null;
      await ctx.db.delete(cohortMentors).where(eq(cohortMentors.id, existing.id));
      await log(args.role, "off");
      return null;
    }
    if (existing) return null;
    const account = await accountAccess(ctx, args.ownerId);
    if (!account?.profile?.completedAt) throw new ApiError("NOT_FOUND", "Member tidak ditemukan.", 404);
    if (account.profile.deactivatedAt) invalid("Aktifkan kembali akun ini sebelum menjadikannya mentor.");
    if (account.permissions.has("assignments.review")) invalid("Anggota ini sudah bisa menilai semua tugas lewat perannya.");
    if ((await enrolledRoles(ctx, args.ownerId)).has(cohort.id)) invalid(`Peserta ${cohort.name} tidak bisa menjadi mentornya.`);
    if (rows.length >= maxMentors) invalid(`Maksimal ${maxMentors} mentor per peran.`);
    await ctx.db.insert(cohortMentors).values({ cohortId: cohort.id, ownerId: args.ownerId, role: args.role, addedBy: user.id, addedAt: Date.now() });
    await log("off", args.role);
    return null;
  },
});

/**
 * The members whose name matches `search` that `setMentor` would make mentors of this role (#683): active, not an owner,
 * not holding `assignments.review` by a role, not a mentor of the role already, and not an active participant of the
 * cohort.
 */
export const mentorOptions = query({
  args: t.Object({ cohortId: t.String(), role: t.String(), search: t.String() }),
  handler: async (ctx, { cohortId, role, search }) => {
    const viewer = await requirePermission(ctx, "programs.manage");
    const [cohort] = await ctx.db.select().from(cohorts).where(eq(cohorts.id, cohortId));
    if (!cohort) notFound();
    if (!cohort.roles.some((item) => item.key === role)) invalid(`Peran “${role}” tidak ada di ${cohort.name}.`);
    const mentors = await ctx.db.select().from(cohortMentors)
      .where(and(eq(cohortMentors.cohortId, cohort.id), eq(cohortMentors.role, role)));
    const picked = new Set(mentors.map((row) => row.ownerId));
    const members = await ctx.db.select({ id: enrolments.ownerId }).from(enrolments)
      .where(and(eq(enrolments.cohortId, cohort.id), eq(enrolments.status, "active")));
    for (const { id } of members) if (id) picked.add(id);
    return memberOptions(ctx, viewer, search, { holds: "assignments.review", skip: (profile) => picked.has(profile.ownerId) });
  },
});

/**
 * The roles the signed-in member mentors, each with its active participants by name only (#32, decision 5): no emails, no
 * campus. Empty for anyone who mentors nothing.
 */
export const mentoring = query({
  args: t.Object({}),
  handler: async (ctx) => {
    const { user } = await requireMember(ctx);
    const mentored = await mentoredRoles(ctx, user.id);
    if (!mentored.size) return [];
    const ids = [...mentored.keys()];
    const programs = await ctx.db.select().from(cohorts).where(inArray(cohorts.id, ids)).orderBy(cohorts.id);
    const rows = await ctx.db.select({
      cohortId: enrolments.cohortId, role: enrolments.role, name: enrolments.name, fullName: memberProfiles.fullName,
    }).from(enrolments).leftJoin(memberProfiles, eq(memberProfiles.ownerId, enrolments.ownerId))
      .where(and(inArray(enrolments.cohortId, ids), eq(enrolments.status, "active")));
    return programs.map(({ id, name, roles }) => ({
      id, name,
      roles: roles.filter((role) => mentored.get(id)?.has(role.key)).map(({ key, name }) => ({
        key, name, participants: rows.filter((row) => row.cohortId === id && row.role === key)
          .map((row) => row.fullName || row.name).sort((a, b) => a.localeCompare(b, "id")),
      })),
    }));
  },
});

/** Open tasks for the caller's role and their own work. No roster emails or other participants' results. */
export const mine = query({
  args: t.Object({}),
  handler: async (ctx) => {
    const { user } = await requireMember(ctx);
    const rows = await ctx.db.select({ row: enrolments, cohort: cohorts, team: teams }).from(enrolments)
      .innerJoin(cohorts, eq(cohorts.id, enrolments.cohortId)).leftJoin(teams, eq(teams.id, enrolments.teamId))
      .where(and(eq(enrolments.ownerId, user.id), eq(enrolments.status, "active")))
      .orderBy(enrolments.creationTime, enrolments.id);
    return Promise.all(rows.filter(({ cohort }) => cohort.status !== "ended").map(async ({ row, cohort, team }) => {
      const open = await ctx.db.select({
        id: assignments.id, slug: assignments.slug, title: assignments.title, dueAt: assignments.dueAt, kind: assignments.kind,
        cohortRoles: assignments.cohortRoles, points: flagSolves.points, solvedAt: flagSolves.solvedAt,
        submittedAt: assignmentSubmissions.submittedAt, revisionRequestedAt: assignmentSubmissions.revisionRequestedAt,
      }).from(assignments)
        .leftJoin(assignmentSubmissions, and(eq(assignmentSubmissions.assignmentId, assignments.id), eq(assignmentSubmissions.ownerId, user.id)))
        .leftJoin(flagSolves, and(eq(assignments.kind, "flag"), eq(flagSolves.assignmentId, assignments.id), eq(flagSolves.ownerId, user.id)))
        .where(and(eq(assignments.cohortId, cohort.id), eq(assignments.status, "published")))
        .orderBy(assignments.dueAt, assignments.creationTime, assignments.id);
      const tasks = open.filter(({ cohortRoles }) => inCohortRoles({ cohortRoles: cohortRoles ?? undefined }, row.role))
        .map(({ id, slug, title, dueAt, kind, points, solvedAt, submittedAt, revisionRequestedAt }) => ({
          id, slug, title, dueAt, kind, points, submittedAt: submittedAt ?? solvedAt, revisionRequestedAt,
          late: submittedAt !== null && isLate(submittedAt, dueAt),
        }));
      return {
        id: row.id, cohort: { name: cohort.name, slug: cohort.slug }, role: { key: row.role, name: roleName(cohort, row.role) },
        team: team && { name: team.name, teammates: await teammatesOf(ctx, row, team.id, cohort) }, tasks,
      };
    }));
  },
});

const detail = { tags: ["Cohorts"] };
export const cohortsRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/cohorts" })
  .post("/mine", serve(deps, mine), { body: mine.args, detail })
  .post("/setMentor", serve(deps, setMentor), { body: setMentor.args, detail })
  .post("/mentorOptions", serve(deps, mentorOptions), { body: mentorOptions.args, detail })
  .post("/mentoring", serve(deps, mentoring), { body: mentoring.args, detail })
  .post("/teamList", serve(deps, teamList), { body: teamList.args, detail })
  .post("/createTeam", serve(deps, createTeam), { body: createTeam.args, detail })
  .post("/renameTeam", serve(deps, renameTeam), { body: renameTeam.args, detail })
  .post("/deleteTeam", serve(deps, deleteTeam), { body: deleteTeam.args, detail })
  .post("/setTeam", serve(deps, setTeam), { body: setTeam.args, detail })
  .post("/myTeams", serve(deps, myTeams), { body: myTeams.args, detail })
  .post("/roster", serve(deps, roster), { body: roster.args, detail })
  .post("/participants", serve(deps, participants), { body: participants.args, detail })
  .post("/importRoster", serve(deps, importRoster), { body: importRoster.args, detail })
  .post("/importEnrolments", serve(deps, importEnrolments), { body: importEnrolments.args, detail })
  .post("/setRole", serve(deps, setRole), { body: setRole.args, detail })
  .post("/setStatus", serve(deps, setStatus), { body: setStatus.args, detail })
  .post("/setEmail", serve(deps, setEmail), { body: setEmail.args, detail })
  .post("/exportBevy", serve(deps, exportBevy), { body: exportBevy.args, detail })
  .post("/list", serve(deps, list), { body: list.args, detail })
  .post("/create", serve(deps, create), { body: create.args, detail })
  .post("/update", serve(deps, update), { body: update.args, detail })
  .post("/claimMine", serve(deps, claimMine), { body: claimMine.args, detail })
  .post("/myInvitation", serve(deps, myInvitation), { body: myInvitation.args, detail });
