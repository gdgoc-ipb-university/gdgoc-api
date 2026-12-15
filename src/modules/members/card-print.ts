import { and, asc, desc, gt, sql } from "drizzle-orm";
import { Elysia, t } from "elysia";
import { PRINT_BATCH, type PhotoSource } from "../../../packages/shared/src/lib/card-print";
import { chapterPeriod } from "../../../packages/shared/src/lib/chapter";
import { matchesFilters, noFilters } from "../../../packages/shared/src/lib/member-table";
import type { Tx } from "../../db/client";
import { after, cursorKey, pageLimit, paginationOpts, toPage } from "../../db/paginate";
import { memberProfiles } from "../../db/schema/members";
import { nameSearch } from "../../db/search";
import { ApiError, mutation, query } from "../../functions";
import { type RouteDeps, serve } from "../../routes";
import { logAccess } from "../access/access-log";
import { accountAccess, requirePermission } from "../access/permissions";
import { cardOf, cardStatus, fullCard, issue } from "./cards";
import { filterContext, filterFacts, filtersValidator } from "./filters";

// Bulk card printing for staff (gdgoc-web#159), from convex/cards.ts: who to print, issuing missing numbers, and the
// cards with their tokens at print time.

type Profile = typeof memberProfiles.$inferSelect;

const photoSource = (profile: Pick<Profile, "photoStorageId">, image: string | null | undefined): PhotoSource =>
  profile.photoStorageId ? "uploaded" : image ? "google" : "initial";

/** One call of `printCards` or `issueFor` takes `PRINT_BATCH` members; the print page sends them in batches. */
function batch(ownerIds: string[]) {
  if (ownerIds.length > PRINT_BATCH) throw new ApiError("TOO_MANY", `Paling banyak ${PRINT_BATCH} anggota sekaligus.`);
  return [...new Set(ownerIds)];
}

/**
 * One page of profiles in Convex's order: by name match for a search (best first, then newest), else by when they
 * finished onboarding. The page is of profiles read; the caller's filter may keep fewer, as Convex's did.
 */
async function profilePage(db: Tx, term: string, { numItems, cursor }: { numItems: number; cursor: string | null }) {
  const key = cursorKey(cursor);
  const limit = pageLimit(numItems);
  if (term) {
    const named = nameSearch(term);
    if (!named) return toPage<Profile>([], numItems, () => []);
    const { match, rank } = named(memberProfiles.fullName);
    // As float8, so the cursor's copy of a rank compares equal to the rank itself.
    const score = sql<number>`(${rank})::float8`;
    const rows = await db.select({ profile: memberProfiles, score }).from(memberProfiles)
      .where(and(match, key ? after([score, memberProfiles.creationTime, memberProfiles.id], key, "desc") : undefined))
      .orderBy(desc(score), desc(memberProfiles.creationTime), desc(memberProfiles.id)).limit(limit);
    const page = toPage(rows, numItems, ({ profile, score }) => [score, profile.creationTime, profile.id]);
    return { ...page, page: page.page.map(({ profile }) => profile) };
  }
  const rows = await db.select().from(memberProfiles)
    .where(and(gt(memberProfiles.completedAt, 0), key ? after([memberProfiles.completedAt, memberProfiles.creationTime, memberProfiles.id], key, "asc") : undefined))
    .orderBy(asc(memberProfiles.completedAt), asc(memberProfiles.creationTime), asc(memberProfiles.id)).limit(limit);
  return toPage(rows, numItems, (profile) => [profile.completedAt, profile.creationTime, profile.id]);
}

/**
 * The members staff chose to print, page by page as the members CSV: everyone matching the members table's search and
 * filters, or the members they ticked. For each: name, tag, this chapter year's card number or null (no card, or one
 * from an earlier year), blocked, active, and the photo source. Never the QR token: `printCards` gives that at print time.
 */
export const printSelection = query({
  args: t.Object({
    selection: t.Union([
      t.Object({ kind: t.Literal("filters"), search: t.String(), filters: filtersValidator }),
      t.Object({ kind: t.Literal("picked"), ownerIds: t.Array(t.String()) }),
    ]),
    paginationOpts,
  }),
  handler: async (ctx, { selection, paginationOpts: opts }) => {
    await requirePermission(ctx, "cards.manage");
    const term = selection.kind === "filters" ? selection.search.trim().slice(0, 80) : "";
    const result = await profilePage(ctx.db, term, opts);
    const picked = selection.kind === "picked" ? new Set(selection.ownerIds) : null;
    const filters = selection.kind === "filters" ? { ...noFilters, ...selection.filters } : noFilters;
    const context = await filterContext(ctx, picked ? noFilters : filters);
    const chosen = result.page.filter((profile) => profile.completedAt && (picked ? picked.has(profile.ownerId) : matchesFilters(filterFacts(profile, context), filters)));
    return {
      ...result,
      page: await Promise.all(chosen.map(async (profile) => {
        const [holder, card] = await Promise.all([accountAccess(ctx, profile.ownerId), cardOf(ctx.db, profile.ownerId)]);
        return {
          ownerId: profile.ownerId, name: profile.fullName, memberType: profile.memberType ?? null, division: profile.division ?? null,
          active: holder?.active ?? !profile.deactivatedAt, number: card?.period === chapterPeriod.year ? card.number : null,
          blocked: Boolean(card?.revokedAt), photo: photoSource(profile, holder?.user.image),
        };
      })),
    };
  },
});

/**
 * The whole card of each given member who has this chapter year's card, QR token included, for the print PDF. Read at
 * print time, so a QR replaced after the summary prints current. Members without one are left out.
 */
export const printCards = query({
  args: t.Object({ ownerIds: t.Array(t.String()) }),
  handler: async (ctx, { ownerIds }) => {
    await requirePermission(ctx, "cards.manage");
    const now = Date.now();
    const cards = await Promise.all(batch(ownerIds).map(async (ownerId) => {
      const [card, holder] = await Promise.all([cardOf(ctx.db, ownerId), accountAccess(ctx, ownerId)]);
      if (!card || card.period !== chapterPeriod.year || !holder?.profile?.completedAt) return null;
      return { ...await fullCard(ctx.config, card, holder, cardStatus(card, holder, now)), photoSource: photoSource(holder.profile, holder.user.image) };
    }));
    return cards.filter((card) => card !== null);
  },
});

/**
 * Staff issue this chapter year's card to members who have none yet (gdgoc-web#159), exactly as `ensure` does when a
 * member opens theirs: the year's next number and a new token, so a number is never reused. A member who already has
 * this year's card is left as it is, so sending the same list twice issues nothing new; a blocked card, an inactive or
 * not onboarded account is skipped. Numbers follow the order given. Each card issued is logged as `cardIssued`.
 */
export const issueFor = mutation({
  args: t.Object({ ownerIds: t.Array(t.String()) }),
  handler: async (ctx, { ownerIds }) => {
    const actor = await requirePermission(ctx, "cards.manage");
    const issued: { ownerId: string; number: string }[] = [];
    const skipped: { ownerId: string; reason: "current" | "blocked" | "inactive" | "missing" }[] = [];
    // One at a time: each number reads and writes the year's counter.
    for (const ownerId of batch(ownerIds)) {
      const holder = await accountAccess(ctx, ownerId);
      if (!holder?.profile?.completedAt) { skipped.push({ ownerId, reason: "missing" }); continue; }
      if (!holder.active) { skipped.push({ ownerId, reason: "inactive" }); continue; }
      const card = await cardOf(ctx.db, ownerId);
      if (card?.revokedAt) { skipped.push({ ownerId, reason: "blocked" }); continue; }
      if (card?.period === chapterPeriod.year) { skipped.push({ ownerId, reason: "current" }); continue; }
      const number = await issue(ctx.db, ownerId, card);
      await logAccess(ctx, { actorId: actor.user.id, targetId: ownerId, change: "cardIssued", from: card?.number ?? "none", to: number });
      issued.push({ ownerId, number });
    }
    return { issued, skipped };
  },
});

export const cardPrintRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/cards" })
  .post("/printSelection", serve(deps, printSelection), { body: printSelection.args, detail: { tags: ["Members"] } })
  .post("/printCards", serve(deps, printCards), { body: printCards.args, detail: { tags: ["Members"] } })
  .post("/issueFor", serve(deps, issueFor), { body: issueFor.args, detail: { tags: ["Members"] } });
