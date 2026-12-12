// The staff overview's member counts, stored instead of counted on every read (gdgoc-web#471): one `member_stats` row,
// ported from convex/memberCounts.ts. Every write to `member_profiles` goes through `insertProfile`, `patchProfile` or
// `deleteProfile` below, which compare the profile's counted facts before and after and adjust the row only when one
// of them changed, so a name or photo edit writes nothing extra. `rebuild` counts from the profiles themselves, daily
// from the worker (`memberCounts.rebuild`), to put right any write that went around these helpers.

import { asc, eq, gt, inArray } from "drizzle-orm";
import { t } from "elysia";
import { audienceGroups, type AudienceGroup } from "../../../packages/shared/src/lib/assignment";
import { divisions } from "../../../packages/shared/src/lib/onboarding";
import type { Tx } from "../../db/client";
import { memberProfiles, memberStats } from "../../db/schema/members";
import { mutation } from "../../functions";

type Profile = typeof memberProfiles.$inferSelect;
type NewProfile = typeof memberProfiles.$inferInsert;

/** The fields a profile's counts come from, read before and after each write. */
const counted = {
  completedAt: memberProfiles.completedAt, memberType: memberProfiles.memberType, deactivatedAt: memberProfiles.deactivatedAt,
  tagConfirmedAt: memberProfiles.tagConfirmedAt, joinedVia: memberProfiles.joinedVia, division: memberProfiles.division,
};
type Counted = Partial<Pick<Profile, keyof typeof counted>>;

/**
 * The counts one profile adds to: none before onboarding is complete. Owners come from the allowlist, not the profile,
 * so `countedStats` corrects their deactivated count when it reads.
 */
export function countKeys(profile: Counted | null): string[] {
  if (!profile?.completedAt) return [];
  const tagged = profile.memberType === "core" || profile.memberType === "bod";
  return [
    "members",
    ...(tagged ? [profile.memberType!] : []),
    ...(profile.deactivatedAt ? ["deactivated"] : []),
    ...(tagged && !profile.tagConfirmedAt ? ["unconfirmed"] : []),
    ...(profile.joinedVia === "league" ? ["league"] : []),
    ...(profile.division ? [`division:${profile.division}`] : []),
    // The active members a gathering's audience counts, by community tag (gdgoc-web#685).
    ...(profile.memberType && !profile.deactivatedAt ? [`audience:${profile.memberType}`] : []),
  ];
}

const toRows = (counts: Map<string, number>) => [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([key, count]) => ({ key, count }));
const tally = (rows: { key: string; count: number }[]) => new Map(rows.map(({ key, count }) => [key, count]));

/** The one row, or none before the first rebuild. */
async function statsRow(db: Tx): Promise<typeof memberStats.$inferSelect | null> {
  const [row] = await db.select().from(memberStats).orderBy(asc(memberStats.creationTime), asc(memberStats.id)).limit(1);
  return row ?? null;
}

async function adjust(db: Tx, before: Counted | null, after: Counted | null) {
  const delta = new Map<string, number>();
  for (const key of countKeys(before)) delta.set(key, (delta.get(key) ?? 0) - 1);
  for (const key of countKeys(after)) delta.set(key, (delta.get(key) ?? 0) + 1);
  const changed = [...delta].filter(([, by]) => by !== 0);
  if (!changed.length) return;
  // Before the first rebuild there is nothing to adjust: the rebuild counts this profile as it then stands.
  const row = await statsRow(db);
  if (!row) return;
  // A row from before the audience counts gets them whole from the next rebuild; until then readers count profiles.
  const audiences = row.counts.some(({ key }) => key.startsWith("audience:"));
  const apply = changed.filter(([key]) => audiences || !key.startsWith("audience:"));
  if (!apply.length) return;
  const counts = tally(row.counts);
  for (const [key, by] of apply) counts.set(key, (counts.get(key) ?? 0) + by);
  await db.update(memberStats).set({ counts: toRows(counts) }).where(eq(memberStats.id, row.id));
}

export async function insertProfile(db: Tx, profile: NewProfile) {
  const [row] = await db.insert(memberProfiles).values(profile).returning();
  await adjust(db, null, row!);
  return row!;
}

/** Clear a field with `null`: Drizzle leaves `undefined` out of the update, where Convex's patch removed it. */
export async function patchProfile(db: Tx, id: string, patch: Partial<NewProfile>) {
  const [before] = await db.select(counted).from(memberProfiles).where(eq(memberProfiles.id, id));
  const [after] = await db.update(memberProfiles).set(patch).where(eq(memberProfiles.id, id)).returning();
  await adjust(db, before ?? null, after ?? null);
  return after ?? null;
}

export async function deleteProfile(db: Tx, id: string) {
  const [before] = await db.delete(memberProfiles).where(eq(memberProfiles.id, id)).returning(counted);
  await adjust(db, before ?? null, null);
}

/** How many members have finished onboarding, from the stored row; null until the first rebuild. */
export async function memberTotal(db: Tx) {
  const row = await statsRow(db);
  return row ? row.counts.find(({ key }) => key === "members")?.count ?? 0 : null;
}

/**
 * Active, onboarded members per community tag, which a gathering's audience counts. Null until a rebuild has stored
 * them: the keys came after the table (gdgoc-web#685), so a row from before has none.
 */
export async function audienceCounts(db: Tx): Promise<Record<AudienceGroup, number> | null> {
  const row = await statsRow(db);
  if (!row?.counts.some(({ key }) => key.startsWith("audience:"))) return null;
  const counts = tally(row.counts);
  return Object.fromEntries(audienceGroups.map((group) => [group, counts.get(`audience:${group}`) ?? 0])) as Record<AudienceGroup, number>;
}

/** The counts a profile decides. Who holds which role is counted from the assignments (`dashboard.stats`, #8). */
export type MemberStats = {
  members: number; core: number; bod: number; deactivated: number; owners: number;
  unconfirmed: number; league: number; divisions: Record<string, number>;
};

/**
 * The stored counts, with the owners' profiles (one or two) read to correct for access the allowlist gives: an owner is
 * never counted as deactivated. Null until the first rebuild.
 */
export async function countedStats(db: Tx, owners: ReadonlySet<string>): Promise<MemberStats | null> {
  const row = await statsRow(db);
  if (!row) return null;
  const counts = tally(row.counts);
  const count = (key: string) => counts.get(key) ?? 0;
  const ownerProfiles = owners.size
    ? (await db.select({ completedAt: memberProfiles.completedAt, deactivatedAt: memberProfiles.deactivatedAt }).from(memberProfiles)
      .where(inArray(memberProfiles.ownerId, [...owners]))).filter((profile) => profile.completedAt)
    : [];
  return {
    members: count("members"),
    core: count("core"), bod: count("bod"),
    deactivated: count("deactivated") - ownerProfiles.filter((profile) => profile.deactivatedAt).length,
    owners: ownerProfiles.length,
    unconfirmed: count("unconfirmed"), league: count("league"),
    divisions: Object.fromEntries(divisions.map((division) => [division, count(`division:${division}`)])),
  };
}

/**
 * Counts every onboarded profile into the `member_stats` row, in one transaction (about 4,500 profiles in Dec 2026).
 * The worker runs it daily (`memberCounts.rebuild`), and it logs any count it had to correct so a write that skipped the
 * helpers shows up. The converter also runs it once after the import.
 */
export const rebuild = mutation({
  internal: true,
  args: t.Object({}),
  handler: ({ db }) => rebuildCounts(db),
});

/** The converter rebuilds counts inside the same transaction as the imported profiles. */
export async function rebuildCounts(db: Tx) {
  const counts = new Map<string, number>();
  for (const profile of await db.select(counted).from(memberProfiles).where(gt(memberProfiles.completedAt, 0))) {
    for (const key of countKeys(profile)) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const row = await statsRow(db);
  const rows = toRows(counts);
  const stored = tally(row?.counts ?? []);
  const drift = row ? [...new Set([...counts.keys(), ...stored.keys()])].filter((key) => (counts.get(key) ?? 0) !== (stored.get(key) ?? 0)) : [];
  if (drift.length) console.warn(`memberCounts.rebuild corrected ${drift.join(", ")}`);
  if (!row) await db.insert(memberStats).values({ counts: rows, rebuiltAt: Date.now() });
  else if (drift.length) await db.update(memberStats).set({ counts: rows, rebuiltAt: Date.now() }).where(eq(memberStats.id, row.id));
  return { members: counts.get("members") ?? 0, drift };
}
