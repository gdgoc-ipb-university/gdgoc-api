import { and, asc, count, countDistinct, desc, eq, exists, gt, inArray, notExists, notInArray, or, sql } from "drizzle-orm";
import { t } from "elysia";
import { activeFilterCount, DEFAULT_SORT, NO_ROLE, noFilters, OWNER_ROLE, pageSlice } from "../../../packages/shared/src/lib/member-table";
import { divisions } from "../../../packages/shared/src/lib/onboarding";
import { permissions as everyPermission } from "../../../packages/shared/src/lib/permissions";
import type { Tx } from "../../db/client";
import { after, cursorKey, pageLimit, paginationOpts, toPage } from "../../db/paginate";
import { gatherings } from "../../db/schema/programs";
import { memberProfiles as p, roleAssignments, roles } from "../../db/schema/members";
import { nameSearch } from "../../db/search";
import { query } from "../../functions";
import { heldRoles, ownerIds, requirePermission, shownAccount } from "../access/permissions";
import { countedStats, memberTotal, type MemberStats } from "../members/counts";
import { filtersValidator } from "../members/filters";
import { photoUrl } from "../members/photos";
import { memberRows } from "./rows";

// The staff overview and members list, from convex/dashboard.ts. Every list filters, sorts, counts and pages in SQL:
// Convex read every onboarded profile for a filter or a name sort (#8: no staff list reads a whole table).

const byName = (a: string, b: string) => a.localeCompare(b, "id");

/** The signed-in account as the dashboard shows it: who, what it may open, and its own profile answers. */
export const viewer = query({
  args: t.Object({}),
  handler: async (ctx) => {
    const shown = await shownAccount(ctx);
    if (!shown?.access.user.emailVerified) return null;
    const { access } = shown;
    const { user, profile } = access;
    const held = await heldRoles(ctx, shown);
    // Runs the door of a gathering that is not over yet, so the sidebar offers Kehadiran.
    const [door] = await ctx.db.select({ id: gatherings.id }).from(gatherings)
      .where(and(inArray(gatherings.status, ["draft", "open"]), sql`${user.id} = any(${gatherings.helpers})`)).limit(1);
    return {
      id: user.id, name: profile?.fullName || user.name, email: user.email,
      role: access.role, active: access.active, onboarded: Boolean(profile?.completedAt),
      // What the sidebar and each page offer; the server checks the same keys (`requirePermission`).
      permissions: everyPermission.filter((key) => access.permissions.has(key)), roles: held.map((role) => role.name).sort(byName),
      memberType: profile?.memberType ?? null, division: profile?.division ?? null, tagConfirmed: Boolean(profile?.tagConfirmedAt),
      campus: profile?.campus ?? "", studyProgram: profile?.studyProgram ?? "", instagram: profile?.instagram ?? "",
      photo: await photoUrl(ctx.config, profile, user.image), photoUploaded: Boolean(profile?.photoStorageId),
      doorHelper: Boolean(door),
    };
  },
});

/** Whether a profile is an owner's, from the allowlisted accounts. */
const ownerIn = (owners: ReadonlySet<string>) => (owners.size ? inArray(p.ownerId, [...owners]) : sql`false`);
const deactivated = sql`coalesce(${p.deactivatedAt}, 0) <> 0`;
const tagged = inArray(p.memberType, ["core", "bod"]);

/**
 * One numbered page of onboarded members, with the total so the page can show "1–25 dari 312". A name search ranks best
 * match first unless `sort` is given. A deactivated owner counts as active in every facet, as the allowlist makes them,
 * where Convex's facets saw owners only while the Peran facet was in use.
 */
export const members = query({
  args: t.Object({
    search: t.String(), filters: filtersValidator,
    sort: t.Optional(t.Union([t.Literal("joined-desc"), t.Literal("joined-asc"), t.Literal("name-asc"), t.Literal("name-desc")])),
    page: t.Number(), pageSize: t.Number(),
  }),
  handler: async (ctx, { search, filters: given, sort, page, pageSize }) => {
    await requirePermission(ctx, "members.view");
    const filters = { ...noFilters, ...given };
    const term = search.trim().slice(0, 80);
    const order = sort ?? (term ? null : DEFAULT_SORT);
    const owner = ownerIn(await ownerIds(ctx));
    const named = term ? nameSearch(term) : null;
    const found = named?.(p.fullName);
    if (term && !found) {
      const slice = pageSlice(0, page, pageSize);
      return { rows: [], total: 0, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount };
    }
    const anyRole = (ids?: string[]) => ctx.db.select({ one: sql`1` }).from(roleAssignments)
      .where(and(eq(roleAssignments.ownerId, p.ownerId), ids ? inArray(roleAssignments.roleId, ids) : undefined));
    const roleIds = filters.roles.filter((value) => value !== OWNER_ROLE && value !== NO_ROLE);
    const where = and(
      gt(p.completedAt, 0),
      found?.match,
      // The Peran facet: owners, members holding a role given by hand, or members without one (gdgoc-web#702).
      filters.roles.length ? or(
        filters.roles.includes(OWNER_ROLE) ? owner : undefined,
        roleIds.length ? and(sql`not ${owner}`, exists(anyRole(roleIds))) : undefined,
        filters.roles.includes(NO_ROLE) ? and(sql`not ${owner}`, notExists(anyRole())) : undefined,
      ) ?? sql`false` : undefined,
      filters.community.length ? inArray(sql`coalesce(${p.memberType}, 'member')`, filters.community) : undefined,
      filters.divisions.length ? inArray(sql`coalesce(${p.division}, '')`, filters.divisions) : undefined,
      filters.status === "active" ? or(owner, sql`not ${deactivated}`) : filters.status === "deactivated" ? and(sql`not ${owner}`, deactivated) : undefined,
      filters.tag === "confirmed" ? and(tagged, sql`coalesce(${p.tagConfirmedAt}, 0) <> 0`)
        : filters.tag === "unconfirmed" ? and(tagged, sql`coalesce(${p.tagConfirmedAt}, 0) = 0`) : undefined,
      filters.league ? eq(p.joinedVia, "league") : undefined,
    );
    const stored = !term && !activeFilterCount(filters) ? await memberTotal(ctx.db) : null;
    const total = stored ?? (await ctx.db.select({ total: count() }).from(p).where(where))[0]!.total;
    const slice = pageSlice(total, page, pageSize);
    const name = sql`btrim(${p.fullName}) collate "member_name"`;
    const ordering = order === "name-asc" || order === "name-desc"
      ? [order === "name-asc" ? asc(name) : desc(name), desc(p.completedAt), desc(p.creationTime), desc(p.id)]
      : order === "joined-asc" ? [asc(p.completedAt), asc(p.creationTime), asc(p.id)]
      : order === "joined-desc" ? [desc(p.completedAt), desc(p.creationTime), desc(p.id)]
      : [desc(found!.rank), desc(p.creationTime), desc(p.id)];
    const profiles = await ctx.db.select().from(p).where(where).orderBy(...ordering).offset(slice.start).limit(slice.pageSize);
    return { rows: await memberRows(ctx, profiles), total, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount };
  },
});

/** One page of the members CSV, for `members.export`: it carries every member's email and leaves the dashboard. */
export const exportMembers = query({
  args: t.Object({ paginationOpts }),
  handler: async (ctx, { paginationOpts: { numItems, cursor } }) => {
    await requirePermission(ctx, "members.export");
    const key = cursorKey(cursor);
    const profiles = await ctx.db.select().from(p)
      .where(and(gt(p.completedAt, 0), key ? after([p.completedAt, p.creationTime, p.id], key, "asc") : undefined))
      .orderBy(asc(p.completedAt), asc(p.creationTime), asc(p.id)).limit(pageLimit(numItems));
    const result = toPage(profiles, numItems, (profile) => [profile.completedAt, profile.creationTime, profile.id]);
    return { ...result, page: await memberRows(ctx, result.page) };
  },
});

/**
 * The counts of every onboarded profile in one aggregate: what `stats` reads until the first `memberCounts.rebuild` has
 * stored them (#7), and the reference the stored counts are tested against.
 */
export async function scanStats(db: Tx, owners: ReadonlySet<string>): Promise<MemberStats> {
  const owner = ownerIn(owners);
  const [row] = await db.select({
    members: count(),
    core: count(sql`case when ${p.memberType} = 'core' then 1 end`),
    bod: count(sql`case when ${p.memberType} = 'bod' then 1 end`),
    deactivated: count(sql`case when not ${owner} and ${deactivated} then 1 end`),
    owners: count(sql`case when ${owner} then 1 end`),
    unconfirmed: count(sql`case when ${tagged} and coalesce(${p.tagConfirmedAt}, 0) = 0 then 1 end`),
    league: count(sql`case when ${p.joinedVia} = 'league' then 1 end`),
  }).from(p).where(gt(p.completedAt, 0));
  const byDivision = await db.select({ division: p.division, members: count() }).from(p).where(gt(p.completedAt, 0)).groupBy(p.division);
  const held = new Map(byDivision.map(({ division, members }) => [division, members]));
  return { ...row!, divisions: Object.fromEntries(divisions.map((division) => [division, held.get(division) ?? 0])) };
}

/**
 * The Peran facet's counts (gdgoc-web#702): each role given by hand (tag roles are not), by name, with how many members
 * hold it, and how many hold any. Owners hold every key without a role, so their rows don't count.
 */
async function roleStats(db: Tx, owners: ReadonlySet<string>) {
  const notOwner = owners.size ? notInArray(roleAssignments.ownerId, [...owners]) : undefined;
  const [roleRows, held, [{ withRoles }]] = await Promise.all([
    db.select({ id: roles.id, name: roles.name }).from(roles).where(sql`coalesce(${roles.tagDivision}, '') = ''`),
    db.select({ roleId: roleAssignments.roleId, members: countDistinct(roleAssignments.ownerId) }).from(roleAssignments).where(notOwner).groupBy(roleAssignments.roleId),
    db.select({ withRoles: countDistinct(roleAssignments.ownerId) }).from(roleAssignments).where(notOwner),
  ]);
  const members = new Map(held.map(({ roleId, members: holders }) => [roleId, holders]));
  return { roles: roleRows.map(({ id, name }) => ({ id, name, members: members.get(id) ?? 0 })).sort((a, b) => byName(a.name, b.name)), withRoles };
}

/** Member counts for the overview and for every option of the members filter, from the stored counts (gdgoc-web#471). */
export const stats = query({
  args: t.Object({}),
  handler: async (ctx) => {
    await requirePermission(ctx, "members.view");
    const owners = await ownerIds(ctx);
    const [counted, roleCounts] = await Promise.all([countedStats(ctx.db, owners), roleStats(ctx.db, owners)]);
    return { ...counted ?? await scanStats(ctx.db, owners), ...roleCounts };
  },
});
