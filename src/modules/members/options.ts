import { desc } from "drizzle-orm";
import type { Permission } from "../../../packages/shared/src/lib/permissions";
import { memberProfiles } from "../../db/schema/members";
import { nameSearch } from "../../db/search";
import type { QueryCtx } from "../../functions";
import { holdersOf, ownerIds } from "../access/permissions";

// The member pickers' search (gdgoc-web#683), from convex/memberOptions.ts. Its callers, the task reviewers, door helpers
// and cohort mentors, come with #9.

type Profile = typeof memberProfiles.$inferSelect;

/** One member a picker offers. `campus` only for viewers holding `members.view`, who see it on the members list. */
export type MemberOption = { ownerId: string; name: string; campus: string | null };

/** Names read from the search per search, and options returned at most. */
const scanned = 25, shown = 10;

/**
 * The members a per-object picker (penilai, penjaga pintu, mentor) can add, whose name matches `search`: the ones its
 * mutation would accept. That is onboarded and active, not an owner, not holding `holds` by any role, and not refused by
 * `skip` (already picked, or a participant of the cohort). Reads up to 25 names, best match first, and returns at most
 * 10 of them. Under two characters it returns none.
 */
export async function memberOptions(
  ctx: QueryCtx, viewer: { permissions: ReadonlySet<Permission> }, search: string,
  { holds, skip }: { holds: Permission; skip: (profile: Profile) => boolean | Promise<boolean> },
): Promise<MemberOption[]> {
  const term = search.trim().slice(0, 80);
  if (term.length < 2) return [];
  const named = nameSearch(term);
  if (!named) return [];
  const { match, rank } = named(memberProfiles.fullName);
  const found = await ctx.db.select().from(memberProfiles).where(match)
    .orderBy(desc(rank), desc(memberProfiles.creationTime), desc(memberProfiles.id)).limit(scanned);
  if (!found.length) return [];
  const [owners, holder] = await Promise.all([ownerIds(ctx), holdersOf(ctx, [holds])]);
  const campus = viewer.permissions.has("members.view");
  const options: MemberOption[] = [];
  for (const profile of found) {
    if (!profile.completedAt || profile.deactivatedAt || owners.has(profile.ownerId) || holder(profile.ownerId, profile)) continue;
    if (await skip(profile)) continue;
    options.push({ ownerId: profile.ownerId, name: profile.fullName, campus: campus ? profile.campus : null });
    if (options.length === shown) break;
  }
  return options;
}
