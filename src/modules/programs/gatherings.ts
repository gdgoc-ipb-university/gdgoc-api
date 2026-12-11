import { and, count, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import { Elysia, t } from "elysia";
import { fromJakartaInput, type AudienceGroup } from "../../../packages/shared/src/lib/assignment";
import { maxHelpers, normalizeGathering, validateGathering, type GatheringValues } from "../../../packages/shared/src/lib/gathering";
import { pageSlice } from "../../../packages/shared/src/lib/member-table";
import { memberProfiles } from "../../db/schema/members";
import { checkIns, gatherings } from "../../db/schema/programs";
import { ApiError, mutation, query, type QueryCtx } from "../../functions";
import { type RouteDeps, serve } from "../../routes";
import { logAccess } from "../access/access-log";
import { accountAccess, requireMember, requirePermission } from "../access/permissions";
import { memberOptions } from "../members/options";
import { audienceCounts } from "../members/counts";

// From convex/gatherings.ts. Helpers can work the door of just the gatherings they help with.
type Gathering = typeof gatherings.$inferSelect;
const memberType = t.Union([t.Literal("member"), t.Literal("core"), t.Literal("bod")]);
const gatheringStatus = t.Union([t.Literal("draft"), t.Literal("open"), t.Literal("closed")]);
const gatheringInput = t.Object({ title: t.String(), startsAt: t.String(), endsAt: t.String(), venue: t.String(), audience: t.Array(memberType) });

function notFound(): never { throw new ApiError("NOT_FOUND", "Kegiatan tidak ditemukan.", 404); }

function clean(values: GatheringValues) {
  const normal = normalizeGathering(values);
  const errors = validateGathering(normal);
  if (Object.keys(errors).length) throw new ApiError("VALIDATION", "Lengkapi isian yang ditandai.", 400, errors);
  return { title: normal.title, venue: normal.venue, audience: normal.audience, startsAt: fromJakartaInput(normal.startsAt), endsAt: fromJakartaInput(normal.endsAt) };
}

async function gatheringFor(ctx: QueryCtx, id: string) {
  const [gathering] = await ctx.db.select().from(gatherings).where(eq(gatherings.id, id));
  if (!gathering) notFound();
  return gathering;
}

async function audienceSizes(ctx: QueryCtx): Promise<Record<AudienceGroup, number>> {
  const stored = await audienceCounts(ctx.db);
  if (stored) return stored;
  const sizes = { member: 0, core: 0, bod: 0 };
  const rows = await ctx.db.select({ tag: memberProfiles.memberType, total: count() }).from(memberProfiles)
    .where(and(gt(memberProfiles.completedAt, 0), isNull(memberProfiles.deactivatedAt))).groupBy(memberProfiles.memberType);
  for (const row of rows) if (row.tag) sizes[row.tag] = row.total;
  return sizes;
}
const audienceSize = (gathering: Gathering, sizes: Record<AudienceGroup, number>) => gathering.audience.reduce((sum, group) => sum + sizes[group], 0);

/**
 * One page of gatherings, newest first, with how many came out of how many in the audience. `gatherings.manage` sees
 * all; helpers their own. The search reads names and venues; `counts` holds each status's share of it.
 */
export const list = query({
  args: t.Object({ search: t.String(), status: t.Union([t.Literal("all"), gatheringStatus]), page: t.Number(), pageSize: t.Number() }),
  handler: async (ctx, { search, status, page, pageSize }) => {
    const access = await requireMember(ctx);
    const staff = access.permissions.has("gatherings.manage");
    // A few gatherings a month, so all of them are one short read; check-ins are counted for the page only.
    const all = await ctx.db.select().from(gatherings).orderBy(desc(gatherings.startsAt), desc(gatherings.creationTime), desc(gatherings.id));
    const visible = staff ? all : all.filter((gathering) => gathering.helpers.includes(access.user.id));
    if (!staff && !visible.length) throw new ApiError("FORBIDDEN", "Akses ini hanya untuk pengelola kegiatan dan penjaga pintu kegiatan.", 403);
    const term = search.trim().toLowerCase().slice(0, 80);
    const found = term ? visible.filter((gathering) => `${gathering.title}\n${gathering.venue}`.toLowerCase().includes(term)) : visible;
    const counts = { all: found.length, draft: 0, open: 0, closed: 0 };
    for (const gathering of found) counts[gathering.status] += 1;
    const matching = status === "all" ? found : found.filter((gathering) => gathering.status === status);
    const slice = pageSlice(matching.length, page, pageSize);
    const sizes = await audienceSizes(ctx);
    const shown = matching.slice(slice.start, slice.end);
    const checkedIn = await ctx.db.select({ id: checkIns.gatheringId, total: count() }).from(checkIns)
      .where(inArray(checkIns.gatheringId, shown.map((row) => row.id))).groupBy(checkIns.gatheringId);
    const totals = new Map(checkedIn.map(({ id, total }) => [id, total]));
    const rows = shown.map((gathering) => ({
      id: gathering.id, title: gathering.title, startsAt: gathering.startsAt, endsAt: gathering.endsAt, venue: gathering.venue,
      audience: gathering.audience, status: gathering.status,
      checkIns: totals.get(gathering.id) ?? 0, audienceSize: audienceSize(gathering, sizes),
    }));
    return { rows, counts, total: matching.length, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount };
  },
});

export const create = mutation({
  args: t.Object({ values: gatheringInput }),
  handler: async (ctx, { values }) => {
    const { user } = await requirePermission(ctx, "gatherings.manage");
    const now = Date.now();
    const [row] = await ctx.db.insert(gatherings).values({ ...clean(values), status: "draft", helpers: [], createdBy: user.id, createdAt: now, updatedAt: now }).returning({ id: gatherings.id });
    return row.id;
  },
});

export const update = mutation({
  args: t.Object({ id: t.String(), values: gatheringInput }),
  handler: async (ctx, { id, values }) => {
    await requirePermission(ctx, "gatherings.manage");
    await gatheringFor(ctx, id);
    await ctx.db.update(gatherings).set({ ...clean(values), updatedAt: Date.now() }).where(eq(gatherings.id, id));
    return null;
  },
});

/** Draft, open for check-in, or closed. Closing freezes the list; a gathering with check-ins cannot go back to draft. */
export const setStatus = mutation({
  args: t.Object({ id: t.String(), status: gatheringStatus }),
  handler: async (ctx, { id, status }) => {
    await requirePermission(ctx, "gatherings.manage");
    const gathering = await gatheringFor(ctx, id);
    if (gathering.status === status) return null;
    if (status === "draft" && (await ctx.db.select({ id: checkIns.id }).from(checkIns).where(eq(checkIns.gatheringId, id)).limit(1)).length) {
      throw new ApiError("VALIDATION", "Kegiatan yang sudah punya kehadiran tidak bisa kembali ke draft.");
    }
    await ctx.db.update(gatherings).set({ status, updatedAt: Date.now() }).where(eq(gatherings.id, id));
    return null;
  },
});

/** Deletes a draft that nobody has checked in to. */
export const remove = mutation({
  args: t.Object({ id: t.String() }),
  handler: async (ctx, { id }) => {
    await requirePermission(ctx, "gatherings.manage");
    const gathering = await gatheringFor(ctx, id);
    if (gathering.status !== "draft") throw new ApiError("VALIDATION", "Hanya draft yang bisa dihapus. Tutup kegiatan ini jika sudah selesai.");
    await ctx.db.delete(gatherings).where(eq(gatherings.id, id));
    return null;
  },
});

/** Holders of `gatherings.manage` add or remove a door helper: an active, onboarded member without that key by role. Logged like assignment reviewers. */
export const setHelper = mutation({
  args: t.Object({ id: t.String(), ownerId: t.String(), helper: t.Boolean() }),
  handler: async (ctx, args) => {
    const actor = await requirePermission(ctx, "gatherings.manage");
    const gathering = await gatheringFor(ctx, args.id);
    const log = (from: string, to: string) => logAccess(ctx, { actorId: actor.user.id, targetId: args.ownerId, change: "gatheringHelper", from, to, gatheringId: gathering.id });
    if (!args.helper) {
      if (!gathering.helpers.includes(args.ownerId)) return null;
      await ctx.db.update(gatherings).set({ helpers: gathering.helpers.filter((id) => id !== args.ownerId), updatedAt: Date.now() }).where(eq(gatherings.id, gathering.id));
      await log("on", "off");
      return null;
    }
    if (gathering.helpers.includes(args.ownerId)) return null;
    const account = await accountAccess(ctx, args.ownerId);
    const profile = account?.profile;
    if (!account || !profile?.completedAt) throw new ApiError("NOT_FOUND", "Member tidak ditemukan.", 404);
    if (profile.deactivatedAt) throw new ApiError("VALIDATION", "Aktifkan kembali akun ini sebelum menjadikannya penjaga pintu.");
    if (account.permissions.has("gatherings.manage")) {
      throw new ApiError("VALIDATION", "Anggota ini sudah bisa mencatat kehadiran di semua kegiatan lewat perannya.");
    }
    if (gathering.helpers.length >= maxHelpers) throw new ApiError("VALIDATION", `Maksimal ${maxHelpers} penjaga pintu per kegiatan.`);
    await ctx.db.update(gatherings).set({ helpers: [...gathering.helpers, args.ownerId], updatedAt: Date.now() }).where(eq(gatherings.id, gathering.id));
    await log("off", "on");
    return null;
  },
});

/**
 * The members whose name matches `search` that `setHelper` would add to this gathering (#683): active, not an owner, not
 * holding `gatherings.manage` by a role, and not one of its door helpers already.
 */
export const helperOptions = query({
  args: t.Object({ id: t.String(), search: t.String() }),
  handler: async (ctx, { id, search }) => {
    const viewer = await requirePermission(ctx, "gatherings.manage");
    const gathering = await gatheringFor(ctx, id);
    const picked = new Set(gathering.helpers);
    return memberOptions(ctx, viewer, search, { holds: "gatherings.manage", skip: (profile) => picked.has(profile.ownerId) });
  },
});

const detail = { tags: ["Gatherings"] };
export const gatheringsRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/gatherings" })
  .post("/list", serve(deps, list), { body: list.args, detail })
  .post("/create", serve(deps, create), { body: create.args, detail })
  .post("/update", serve(deps, update), { body: update.args, detail })
  .post("/setStatus", serve(deps, setStatus), { body: setStatus.args, detail })
  .post("/remove", serve(deps, remove), { body: remove.args, detail })
  .post("/setHelper", serve(deps, setHelper), { body: setHelper.args, detail })
  .post("/helperOptions", serve(deps, helperOptions), { body: helperOptions.args, detail });
