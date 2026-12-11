import { t } from "elysia";
import type { MemberFilters } from "../../../packages/shared/src/lib/member-table";
import { memberProfiles, roleAssignments } from "../../db/schema/members";
import type { QueryCtx } from "../../functions";
import { ownerIds } from "../access/permissions";

// The members table's filters (gdgoc-web#702), from convex/dashboard.ts, here with their first caller, card printing.
// The members list itself comes with the dashboard (#8).

const community = t.Union([t.Literal("member"), t.Literal("core"), t.Literal("bod")]);

export const filtersValidator = t.Object({
  // `owner`, `none` or a role's ID.
  roles: t.Optional(t.Array(t.String())),
  // From pages loaded before gdgoc-web#702, which still send the Akses and Peninjau apresiasi facets: accepted and ignored.
  access: t.Optional(t.Array(t.String())), reviewer: t.Optional(t.Boolean()),
  community: t.Optional(t.Array(community)),
  divisions: t.Optional(t.Array(t.String())),
  status: t.Optional(t.Union([t.Literal("all"), t.Literal("active"), t.Literal("deactivated")])),
  tag: t.Optional(t.Union([t.Literal("all"), t.Literal("confirmed"), t.Literal("unconfirmed")])),
  league: t.Optional(t.Boolean()),
});

type FilterContext = { owners: ReadonlySet<string>; assigned: ReadonlyMap<string, string[]> };

/**
 * What the filter needs beside the profiles, read only while the Peran facet is in use: the owners, and the roles given
 * by hand to whom, from every assignment (one row per member and role, a small table).
 */
export async function filterContext(ctx: QueryCtx, filters: Pick<MemberFilters, "roles">): Promise<FilterContext> {
  if (!filters.roles.length) return { owners: new Set(), assigned: new Map() };
  const [owners, rows] = await Promise.all([ownerIds(ctx), ctx.db.select({ ownerId: roleAssignments.ownerId, roleId: roleAssignments.roleId }).from(roleAssignments)]);
  const assigned = new Map<string, string[]>();
  for (const row of rows) assigned.set(row.ownerId, [...assigned.get(row.ownerId) ?? [], row.roleId]);
  return { owners, assigned };
}

/** The filter facts of one onboarded profile; an owner's profile counts as an owner's whatever roles it holds. */
export function filterFacts(profile: typeof memberProfiles.$inferSelect, { owners, assigned }: FilterContext) {
  const owner = owners.has(profile.ownerId);
  return {
    owner, roles: assigned.get(profile.ownerId) ?? [], memberType: profile.memberType, division: profile.division,
    active: owner || !profile.deactivatedAt, tagConfirmed: Boolean(profile.tagConfirmedAt), league: profile.joinedVia === "league",
  };
}
