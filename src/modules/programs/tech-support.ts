import { and, count, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { Elysia, t } from "elysia";
import { pageSlice } from "../../../packages/shared/src/lib/member-table";
import {
  maxOpenRequests, needsMentor, normalizeRequest, techSupportKpis, techSupportLimits, techSupportStatusLabels, techSupportTransitions, validateRequest,
} from "../../../packages/shared/src/lib/tech-support-request";
import { authUser } from "../../db/schema/auth";
import { memberProfiles } from "../../db/schema/members";
import { techSupportRequests as requests, techSupportStatuses } from "../../db/schema/programs";
import { nameSearch } from "../../db/search";
import { ApiError, mutation, type MutationCtx, query } from "../../functions";
import { literals } from "../../literals";
import { type RouteDeps, serve } from "../../routes";
import { requireMember, requirePermission } from "../access/permissions";

// Publish no contact details. Postgres sends this to the #4 listener only after the mutation commits.
async function notify({ db }: MutationCtx) {
  const notice = JSON.stringify({ topic: "staff:support", queries: ["techSupport.queue"] });
  await db.execute(sql`select pg_notify('live', ${notice})`);
}

const requestInput = t.Object({
  competition: t.String(), competitionUrl: t.String(), deadline: t.String(), participation: t.Union([t.Literal("team"), t.Literal("solo"), t.Literal("")]),
  teamName: t.String(), helpKinds: t.Array(t.String()), progress: t.String(), progressDoc: t.Optional(t.String()),
  // Optional only so a page loaded before #251 reaches `submit` and is asked to reload, instead of failing validation.
  whatsapp: t.Optional(t.String()), discord: t.Optional(t.String()),
}, { additionalProperties: false });

const newest = [desc(requests.submittedAt), desc(requests.creationTime), desc(requests.id)];
const statusArg = literals(techSupportStatuses);
const paging = { page: t.Number(), pageSize: t.Number() };

export const mine = query({
  args: t.Object(paging),
  handler: async (ctx, { page, pageSize }) => {
    const { user } = await requireMember(ctx);
    const own = eq(requests.ownerId, user.id);
    const [{ total, open }] = await ctx.db.select({
      total: count(), open: sql<number>`count(*) filter (where ${requests.status} <> 'closed')`.mapWith(Number),
    }).from(requests).where(own);
    const slice = pageSlice(total, page, pageSize);
    const [contact] = await ctx.db.select({ whatsapp: requests.whatsapp, discord: requests.discord }).from(requests)
      .where(and(own, ne(requests.whatsapp, ""))).orderBy(...newest).limit(1);
    // A member never sees internal notes, handler names or the queue's contact fields on a row.
    const rows = await ctx.db.select({
      id: requests.id, competition: requests.competition, competitionUrl: requests.competitionUrl, deadline: requests.deadline,
      participation: requests.participation, teamName: requests.teamName, helpKinds: requests.helpKinds, progress: requests.progress,
      status: requests.status, mentorName: requests.mentorName, submittedAt: requests.submittedAt, updatedAt: requests.updatedAt,
    }).from(requests).where(own).orderBy(...newest).offset(slice.start).limit(slice.pageSize);
    return { rows, open, contact: contact ?? null, total, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount };
  },
});

export const submit = mutation({
  args: t.Object({ values: requestInput }),
  handler: async (ctx, { values }) => {
    const { user } = await requireMember(ctx);
    if (values.whatsapp === undefined) throw new ApiError("OUTDATED", "Form ini sudah diperbarui. Muat ulang halaman, lalu kirim lagi dengan nomor WhatsApp-mu.");
    const now = Date.now();
    const normal = normalizeRequest({ ...values, whatsapp: values.whatsapp, discord: values.discord ?? "" });
    const errors = validateRequest(normal, now);
    if (Object.keys(errors).length) throw new ApiError("VALIDATION", "Lengkapi isian yang ditandai.", 400, errors);
    const [{ open }] = await ctx.db.select({ open: count() }).from(requests)
      .where(and(eq(requests.ownerId, user.id), ne(requests.status, "closed")));
    if (open >= maxOpenRequests) throw new ApiError("LIMIT", `Kamu masih punya ${open} permintaan yang berjalan. Tunggu salah satunya selesai sebelum mengajukan lagi.`, 409);
    const [saved] = await ctx.db.insert(requests).values({
      ...normal, ownerId: user.id, participation: normal.participation || "solo", teamName: normal.teamName || null,
      discord: normal.discord || null, progressDoc: normal.progressDoc || null, status: "new", submittedAt: now, updatedAt: now,
    }).returning({ id: requests.id });
    await notify(ctx);
    return saved.id;
  },
});

export const queue = query({
  args: t.Object({ search: t.String(), status: t.Union([t.Literal("open"), t.Literal("all"), statusArg]), ...paging }),
  handler: async (ctx, { search, status, page, pageSize }) => {
    await requirePermission(ctx, "techSupport.handle");
    // Shared KPIs cover the whole program. Only read the searchable fields and KPI inputs until we know the page.
    const all = await ctx.db.select({
      id: requests.id, ownerId: requests.ownerId, competition: requests.competition, teamName: requests.teamName,
      mentorName: requests.mentorName, status: requests.status, matchedAt: requests.matchedAt,
      submittedAt: requests.submittedAt, participation: requests.participation,
    }).from(requests).orderBy(...newest);
    const term = search.trim().slice(0, 80), lower = term.toLowerCase();
    const name = nameSearch(term)?.(memberProfiles.fullName);
    const named = new Set(name ? (await ctx.db.select({ id: memberProfiles.ownerId }).from(memberProfiles).where(name.match)
      .orderBy(desc(name.rank), desc(memberProfiles.creationTime), desc(memberProfiles.id)).limit(256)).map((row) => row.id) : []);
    const found = term ? all.filter((row) => named.has(row.ownerId) || [row.competition, row.teamName, row.mentorName].some((text) => text?.toLowerCase().includes(lower))) : all;
    const counts = { open: 0, all: found.length, new: 0, matched: 0, inProgress: 0, closed: 0 };
    for (const row of found) { counts[row.status] += 1; if (row.status !== "closed") counts.open += 1; }
    const matching = status === "all" ? found : found.filter((row) => status === "open" ? row.status !== "closed" : row.status === status);
    const slice = pageSlice(matching.length, page, pageSize);
    const shown = matching.slice(slice.start, slice.end);

    const details = await ctx.db.select().from(requests).where(inArray(requests.id, shown.map((row) => row.id))).orderBy(...newest);
    const ids = [...new Set(details.flatMap((row) => row.handledBy ? [row.ownerId, row.handledBy] : [row.ownerId]))];
    const users = await ctx.db.select({ id: authUser.id, email: authUser.email, name: authUser.name }).from(authUser).where(inArray(authUser.id, ids));
    const profiles = await ctx.db.select({ id: memberProfiles.ownerId, fullName: memberProfiles.fullName, campus: memberProfiles.campus,
      memberType: memberProfiles.memberType, division: memberProfiles.division }).from(memberProfiles).where(inArray(memberProfiles.ownerId, ids));
    const accountOf = new Map(users.map((user) => [user.id, user]));
    const profileOf = new Map(profiles.map((profile) => [profile.id, profile]));
    const rows = details.map((row) => {
      const profile = profileOf.get(row.ownerId), account = accountOf.get(row.ownerId);
      return {
        id: row.id, ownerId: row.ownerId, competition: row.competition, competitionUrl: row.competitionUrl, deadline: row.deadline,
        participation: row.participation, teamName: row.teamName ?? null, helpKinds: row.helpKinds, progress: row.progress, progressDoc: row.progressDoc ?? null, status: row.status,
        whatsapp: row.whatsapp ?? null, discord: row.discord ?? null, mentorName: row.mentorName ?? null, note: row.note ?? null, submittedAt: row.submittedAt, updatedAt: row.updatedAt,
        matchedAt: row.matchedAt ?? null, closedAt: row.closedAt ?? null, handledBy: row.handledBy ? profileOf.get(row.handledBy)?.fullName || accountOf.get(row.handledBy)?.name || null : null,
        member: { name: profile?.fullName ?? "Anggota", email: account?.email ?? "", campus: profile?.campus ?? "", memberType: profile?.memberType ?? null, division: profile?.division ?? null },
      };
    });
    return {
      rows, counts, total: matching.length, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount,
      kpis: techSupportKpis(all), waiting: all.flatMap((row) => row.status === "new" ? [row.submittedAt] : []),
    };
  },
});

export const handle = mutation({
  args: t.Object({ id: t.String(), status: statusArg, mentorName: t.String(), note: t.String() }),
  handler: async (ctx, args) => {
    const { user } = await requirePermission(ctx, "techSupport.handle");
    const [row] = await ctx.db.select().from(requests).where(eq(requests.id, args.id));
    if (!row) throw new ApiError("NOT_FOUND", "Permintaan tidak ditemukan.", 404);
    const mentorName = args.mentorName.trim().replace(/\s+/g, " "), note = args.note.trim();
    if (args.status !== row.status && !techSupportTransitions[row.status].includes(args.status)) {
      throw new ApiError("TRANSITION", `Permintaan berstatus ${techSupportStatusLabels[row.status]} tidak bisa langsung menjadi ${techSupportStatusLabels[args.status]}.`);
    }
    if (needsMentor(args.status) && !mentorName) throw new ApiError("VALIDATION", "Tulis nama mentornya.", 400, { mentorName: "Tulis nama mentornya." });
    if (mentorName.length > techSupportLimits.mentorName) throw new ApiError("VALIDATION", `Nama mentor maksimal ${techSupportLimits.mentorName} karakter.`, 400, { mentorName: `Maksimal ${techSupportLimits.mentorName} karakter.` });
    if (note.length > techSupportLimits.note) throw new ApiError("VALIDATION", `Catatan maksimal ${techSupportLimits.note} karakter.`, 400, { note: `Maksimal ${techSupportLimits.note} karakter.` });
    const now = Date.now();
    await ctx.db.update(requests).set({
      status: args.status, mentorName: mentorName || null, note: note || null, updatedAt: now, handledBy: user.id,
      ...(needsMentor(args.status) && !row.matchedAt ? { matchedAt: now } : {}),
      closedAt: args.status === "closed" ? row.closedAt ?? now : null,
    }).where(eq(requests.id, args.id));
    await notify(ctx);
    return null;
  },
});

const detail = { tags: ["Tech Support"] };
export const techSupportRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/techSupport" })
  .post("/mine", serve(deps, mine), { body: mine.args, detail })
  .post("/submit", serve(deps, submit), { body: submit.args, detail })
  .post("/queue", serve(deps, queue), { body: queue.args, detail })
  .post("/handle", serve(deps, handle), { body: handle.args, detail });
