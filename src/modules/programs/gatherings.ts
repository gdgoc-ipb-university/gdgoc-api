import { and, count, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import { Elysia, t } from "elysia";
import { fromJakartaInput, type AudienceGroup } from "../../../packages/shared/src/lib/assignment";
import { maxHelpers, normalizeGathering, validateGathering, type GatheringValues } from "../../../packages/shared/src/lib/gathering";
import { pageSlice } from "../../../packages/shared/src/lib/member-table";
import { cardTokenPattern } from "../../../packages/shared/src/lib/member-card";
import { authUser } from "../../db/schema/auth";
import { nameSearch } from "../../db/search";
import { unique } from "../../db/unique";
import { cardStatus } from "../members/cards";
import { memberCards, memberProfiles } from "../../db/schema/members";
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

/**
 * A holder of `gatherings.manage`, or a door helper of this gathering. Helpers only check people in; `staff` also manage
 * the gathering.
 */
async function requireDoor(ctx: QueryCtx, gathering: Gathering) {
  const access = await requireMember(ctx);
  const staff = access.permissions.has("gatherings.manage");
  if (!staff && !gathering.helpers.includes(access.user.id)) {
    throw new ApiError("FORBIDDEN", "Akses ini hanya untuk pengelola kegiatan dan penjaga pintu kegiatan ini.", 403);
  }
  return { ...access, staff };
}

const inAudience = (gathering: Pick<Gathering, "audience">, profile: Pick<Profile, "memberType">) =>
  Boolean(profile.memberType && gathering.audience.includes(profile.memberType));

type Profile = typeof memberProfiles.$inferSelect;
type CheckIn = typeof checkIns.$inferSelect;

const checkInsOf = (ctx: QueryCtx, id: string) => ctx.db.select().from(checkIns).where(eq(checkIns.gatheringId, id))
  .orderBy(checkIns.ownerId, checkIns.creationTime, checkIns.id);

async function namesOf(ctx: QueryCtx, ids: string[]) {
  const names = await ctx.db.select({ id: authUser.id, name: authUser.name, profile: memberProfiles.fullName }).from(authUser)
    .leftJoin(memberProfiles, eq(memberProfiles.ownerId, authUser.id)).where(inArray(authUser.id, [...new Set(ids)]));
  return new Map(names.map((row) => [row.id, row.profile || row.name]));
}

async function profilesFor(ctx: QueryCtx, rows: CheckIn[]) {
  const profiles = await ctx.db.select().from(memberProfiles).where(inArray(memberProfiles.ownerId, rows.map((row) => row.ownerId)));
  return new Map(profiles.map((profile) => [profile.ownerId, profile]));
}

/** A check-in with its member's name and community tag, and who recorded it. */
const checkInRow = (row: CheckIn, profile: Profile | null, names: Map<string, string | null>) => ({
  id: row.id, ownerId: row.ownerId, name: profile?.fullName ?? "Anggota yang akunnya sudah dihapus",
  memberType: profile?.memberType ?? null, division: profile?.division ?? null,
  checkedInAt: row.checkedInAt, method: row.method, by: names.get(row.checkedInBy) ?? null, outsideAudience: row.outsideAudience,
});

async function searchProfiles(ctx: QueryCtx, term: string, limit: number) {
  const named = nameSearch(term);
  if (!named) return [];
  const { match, rank } = named(memberProfiles.fullName);
  return ctx.db.select().from(memberProfiles).where(match).orderBy(desc(rank), desc(memberProfiles.creationTime), desc(memberProfiles.id)).limit(limit);
}

/**
 * One gathering for its door: how many came and how many in the audience have not, and a page of who came, newest
 * first, searchable by name. Helpers' names are for staff. Who has not come is found by name with `absent`.
 */
export const get = query({
  // A string, so a mistyped link reads as "not found" instead of failing validation.
  args: t.Object({ id: t.String(), search: t.String(), page: t.Number(), pageSize: t.Number() }),
  handler: async (ctx, args) => {
    const { id } = args;
    const [gathering] = await ctx.db.select().from(gatherings).where(eq(gatherings.id, id));
    if (!id || !gathering) { await requirePermission(ctx, "gatherings.manage"); return null; }
    const { staff } = await requireDoor(ctx, gathering);
    const all = (await checkInsOf(ctx, id)).sort((a, b) => b.checkedInAt - a.checkedInAt);
    const term = args.search.trim().slice(0, 80);
    const named = term ? new Set((await searchProfiles(ctx, term, 256)).map((profile) => profile.ownerId)) : null;
    const matching = named ? all.filter((row) => named.has(row.ownerId)) : all;
    const slice = pageSlice(matching.length, args.page, args.pageSize);
    const shown = matching.slice(slice.start, slice.end);
    const names = await namesOf(ctx, [...shown.map((row) => row.checkedInBy), ...(staff ? gathering.helpers : [])]);
    const profiles = await profilesFor(ctx, shown);
    const inside = all.filter((row) => !row.outsideAudience).length;
    return {
      id: gathering.id, title: gathering.title, startsAt: gathering.startsAt, endsAt: gathering.endsAt, venue: gathering.venue,
      audience: gathering.audience, status: gathering.status, staff,
      helpers: staff ? gathering.helpers.map((ownerId) => ({ ownerId, name: names.get(ownerId) ?? "Anggota" })) : [],
      // Counted from the check-ins as marked when they were made, so a member deactivated since can make it one off.
      came: all.length, absent: Math.max(0, audienceSize(gathering, await audienceSizes(ctx)) - inside),
      checkIns: {
        rows: shown.map((row) => checkInRow(row, profiles.get(row.ownerId) ?? null, names)),
        total: matching.length, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount,
      },
    };
  },
});

const absentShown = 20;

/**
 * Active members of the audience who have not come yet and whose name matches the search, for the door to check in by
 * hand: up to 20, and `more` when a fuller name would find others.
 */
export const absent = query({
  args: t.Object({ id: t.String(), search: t.String() }),
  handler: async (ctx, { id, search }) => {
    const gathering = await gatheringFor(ctx, id);
    await requireDoor(ctx, gathering);
    const term = search.trim().slice(0, 80);
    if (term.length < 2) return { rows: [], more: false };
    const [profiles, came] = await Promise.all([searchProfiles(ctx, term, 128), checkInsOf(ctx, id)]);
    const cameIds = new Set(came.map((row) => row.ownerId));
    const matching = profiles.filter((profile) => profile.completedAt && !profile.deactivatedAt && inAudience(gathering, profile) && !cameIds.has(profile.ownerId));
    return {
      rows: matching.slice(0, absentShown).map((profile) => ({ ownerId: profile.ownerId, name: profile.fullName, campus: profile.campus, memberType: profile.memberType ?? null, division: profile.division ?? null })),
      more: matching.length > absentShown || profiles.length === 128,
    };
  },
});

/** Every check-in of a gathering, oldest first, for the staff CSV. */
export const exportCheckIns = query({
  args: t.Object({ id: t.String() }),
  handler: async (ctx, { id }) => {
    await requirePermission(ctx, "gatherings.manage");
    const rows = (await checkInsOf(ctx, id)).sort((a, b) => a.checkedInAt - b.checkedInAt);
    const names = await namesOf(ctx, rows.map((row) => row.checkedInBy));
    const profiles = await profilesFor(ctx, rows);
    return rows.map((row) => {
      const profile = profiles.get(row.ownerId) ?? null;
      return { ...checkInRow(row, profile, names), campus: profile?.campus ?? "", studyProgram: profile?.studyProgram ?? "" };
    });
  },
});

/**
 * Checks a member in while the gathering is open: by a scanned card's token, or by account from the door's list.
 * A second check-in reports the first one's time. Someone outside the audience is checked in only with `allowOutside`,
 * after the door has seen the warning, and is marked as such.
 */
export const checkIn = mutation({
  args: t.Object({ id: t.String(), token: t.Optional(t.String()), ownerId: t.Optional(t.String()), allowOutside: t.Optional(t.Boolean()) }),
  handler: async (ctx, { id, token, ownerId, allowOutside }) => {
    const gathering = await gatheringFor(ctx, id);
    const door = await requireDoor(ctx, gathering);
    if (gathering.status !== "open") throw new ApiError("VALIDATION", "Check-in kegiatan ini belum dibuka atau sudah ditutup.");
    let holder;
    let method: "scan" | "manual";
    if (token !== undefined) {
      const [card] = cardTokenPattern.test(token) ? await ctx.db.select().from(memberCards).where(eq(memberCards.token, token)).limit(1) : [];
      holder = card ? await accountAccess(ctx, card.ownerId) : null;
      if (!card || cardStatus(card, holder, Date.now()) !== "valid") throw new ApiError("VALIDATION", "Kartu ini tidak berlaku, jadi kehadirannya tidak bisa dicatat.");
      method = "scan";
    } else if (ownerId !== undefined) {
      holder = await accountAccess(ctx, ownerId);
      method = "manual";
    } else throw new ApiError("VALIDATION", "Pindai kartu atau pilih anggota yang hadir.");
    if (!holder?.profile?.completedAt || !holder.active) throw new ApiError("NOT_FOUND", "Anggota ini tidak aktif.", 404);
    const { profile } = holder, holderId = holder.user.id;
    const existing = unique(await ctx.db.select().from(checkIns).where(and(eq(checkIns.gatheringId, id), eq(checkIns.ownerId, holderId))).limit(2), "check-in for gathering and member");
    if (existing) return { result: "already" as const, name: profile.fullName, checkedInAt: existing.checkedInAt };
    const outsideAudience = !inAudience(gathering, profile);
    if (outsideAudience && !allowOutside) return { result: "outside" as const, name: profile.fullName, memberType: profile.memberType ?? null, division: profile.division ?? null };
    const checkedInAt = Date.now();
    await ctx.db.insert(checkIns).values({ gatheringId: id, ownerId: holderId, checkedInAt, checkedInBy: door.user.id, method, outsideAudience });
    return { result: "checkedIn" as const, name: profile.fullName, checkedInAt };
  },
});

/** Staff undo a mistaken check-in while the gathering is still open. */
export const removeCheckIn = mutation({
  args: t.Object({ id: t.String() }),
  handler: async (ctx, { id }) => {
    await requirePermission(ctx, "gatherings.manage");
    const [row] = await ctx.db.select().from(checkIns).where(eq(checkIns.id, id));
    if (!row) return null;
    const gathering = await gatheringFor(ctx, row.gatheringId);
    if (gathering.status !== "open") throw new ApiError("VALIDATION", "Daftar hadir kegiatan yang sudah ditutup tidak bisa diubah.");
    await ctx.db.delete(checkIns).where(eq(checkIns.id, id));
    return null;
  },
});

/**
 * One page of the caller's own check-ins (#787), newest first, for their card page: one `by_owner` range, with each
 * gathering read for the page's rows only. It used to stop at the newest 50.
 */
export const mine = query({
  args: t.Object({ page: t.Number(), pageSize: t.Number() }),
  handler: async (ctx, { page, pageSize }) => {
    const { user } = await requireMember(ctx);
    const where = eq(checkIns.ownerId, user.id);
    const [{ total }] = await ctx.db.select({ total: count() }).from(checkIns).where(where);
    const slice = pageSlice(total, page, pageSize);
    const pageRows = ctx.db.select().from(checkIns).where(where)
      .orderBy(desc(checkIns.checkedInAt), desc(checkIns.creationTime), desc(checkIns.id))
      .offset(slice.start).limit(slice.pageSize).as("page_rows");
    const rows = await ctx.db.select({
      id: pageRows.id, title: gatherings.title, venue: gatherings.venue, startsAt: gatherings.startsAt, endsAt: gatherings.endsAt, checkedInAt: pageRows.checkedInAt,
    }).from(pageRows).innerJoin(gatherings, eq(gatherings.id, pageRows.gatheringId))
      .orderBy(desc(pageRows.checkedInAt), desc(pageRows.creationTime), desc(pageRows.id));
    return { rows, total, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount };
  },
});

const detail = { tags: ["Gatherings"] };
export const gatheringsRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/gatherings" })
  .post("/get", serve(deps, get), { body: get.args, detail })
  .post("/absent", serve(deps, absent), { body: absent.args, detail })
  .post("/exportCheckIns", serve(deps, exportCheckIns), { body: exportCheckIns.args, detail })
  .post("/checkIn", serve(deps, checkIn), { body: checkIn.args, detail })
  .post("/removeCheckIn", serve(deps, removeCheckIn), { body: removeCheckIn.args, detail })
  .post("/mine", serve(deps, mine), { body: mine.args, detail })
  .post("/list", serve(deps, list), { body: list.args, detail })
  .post("/create", serve(deps, create), { body: create.args, detail })
  .post("/update", serve(deps, update), { body: update.args, detail })
  .post("/setStatus", serve(deps, setStatus), { body: setStatus.args, detail })
  .post("/remove", serve(deps, remove), { body: remove.args, detail })
  .post("/setHelper", serve(deps, setHelper), { body: setHelper.args, detail })
  .post("/helperOptions", serve(deps, helperOptions), { body: helperOptions.args, detail });
