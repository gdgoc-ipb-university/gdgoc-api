import { and, asc, eq } from "drizzle-orm";
import { Elysia, t } from "elysia";
import { chapterPeriod, inChapterPeriod } from "../../../packages/shared/src/lib/chapter";
import { runsToday } from "../../../packages/shared/src/lib/gathering";
import { cardNumber, cardPrefix, type CardStatus, cardTokenPattern } from "../../../packages/shared/src/lib/member-card";
import type { Config } from "../../config";
import type { Tx } from "../../db/client";
import { cardCounters, memberCards } from "../../db/schema/members";
import { checkIns, gatherings } from "../../db/schema/programs";
import { unique } from "../../db/unique";
import { ApiError, mutation, query } from "../../functions";
import { type RouteDeps, serve } from "../../routes";
import { logAccess } from "../access/access-log";
import { type AccountAccess, accountAccess, requireMember, requireNotProtected, requirePermission, shownAccess } from "../access/permissions";
import { profileOf } from "./members";
import { photoUrl } from "./photos";

// The member card (E10), from convex/cards.ts: one card per member and chapter year, numbered in order, with a QR token
// that a scan at `/k/<token>` checks. The year's counter is read and written in the issuing transaction; two members
// issued at once conflict and one is retried, so a number is never given twice.

type Card = typeof memberCards.$inferSelect;
/** The holder as a card shows them: the account, its profile and whether it is active. Null for no account. */
type Holder = Pick<AccountAccess, "user" | "profile" | "active"> | null;

export async function cardOf(db: Tx, ownerId: string) {
  return unique(await db.select().from(memberCards).where(eq(memberCards.ownerId, ownerId)).limit(2), "card for owner");
}

/** Today's open gatherings whose door an account runs: all of them for active staff, the ones they help at otherwise. */
export async function doorsFor(db: Tx, viewer: { id: string; staff: boolean }, now: number) {
  const open = await db.select().from(gatherings).where(eq(gatherings.status, "open"))
    .orderBy(asc(gatherings.startsAt), asc(gatherings.creationTime), asc(gatherings.id));
  return open.filter((gathering) => runsToday(gathering, now) && (viewer.staff || gathering.helpers.includes(viewer.id)));
}

/** The next member number of the current chapter year, from the year's counter. */
async function nextNumber(db: Tx) {
  const counter = unique(await db.select().from(cardCounters).where(eq(cardCounters.period, chapterPeriod.year)).limit(2), "card counter");
  const issued = (counter?.issued ?? 0) + 1;
  if (counter) await db.update(cardCounters).set({ issued }).where(eq(cardCounters.id, counter.id));
  else await db.insert(cardCounters).values({ period: chapterPeriod.year, issued });
  return cardNumber(cardPrefix(), issued);
}

/** A QR token: random, URL-safe and 128 bits, which `cardTokenPattern` matches. */
const newToken = () => Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");

/**
 * Gives an account this chapter year's card: the next number and a new token, on the card it has from an earlier year or
 * on a new one. Callers check first that it has no card of this year.
 */
export async function issue(db: Tx, ownerId: string, card: Card | null) {
  const fields = { period: chapterPeriod.year, number: await nextNumber(db), token: newToken(), issuedAt: Date.now(), reissuedAt: null };
  if (card) await db.update(memberCards).set(fields).where(eq(memberCards.id, card.id));
  else await db.insert(memberCards).values({ ownerId, ...fields });
  return fields.number;
}

/** Valid only for an onboarded, active holder in the chapter year the card was opened in, and not blocked. */
export function cardStatus(card: Card | null, holder: Holder, now: number): CardStatus {
  if (!card || !holder?.profile?.completedAt) return "unknown";
  if (!holder.active) return "inactive";
  if (card.revokedAt) return "revoked";
  if (card.period !== chapterPeriod.year || !inChapterPeriod(now)) return "expired";
  return "valid";
}

/**
 * Everything the card shows: for its holder, and for staff checking the person in front of them. Never the email. The
 * photo is the uploaded one, else the Google one (photos.photoUrl).
 */
export async function fullCard(config: Config, card: Card, holder: Holder, status: CardStatus) {
  const profile = holder?.profile ?? null;
  return {
    status, ownerId: card.ownerId, number: card.number, token: card.token, period: card.period, issuedAt: card.issuedAt,
    revokedAt: card.revokedAt ?? null, name: profile?.fullName ?? "", photo: await photoUrl(config, profile, holder?.user.image),
    campus: profile?.campus ?? "", studyProgram: profile?.studyProgram ?? "",
    memberType: profile?.memberType ?? null, division: profile?.division ?? null, tagConfirmed: Boolean(profile?.tagConfirmedAt),
  };
}

/** The caller's card, or null before they first open it. The page calls `ensure` on load, which issues it. */
export const mine = query({
  args: t.Object({}),
  handler: async (ctx) => {
    const access = await requireMember(ctx);
    const card = await cardOf(ctx.db, access.user.id);
    return card ? fullCard(ctx.config, card, access, cardStatus(card, access, Date.now())) : null;
  },
});

/**
 * Issues the caller's card the first time they open it, and again with that year's number and a new token once a new
 * chapter year has started. Otherwise it changes nothing, so the page can call it on every load.
 */
export const ensure = mutation({
  args: t.Object({}),
  handler: async (ctx) => {
    const { user } = await requireMember(ctx);
    const card = await cardOf(ctx.db, user.id);
    if (card?.period !== chapterPeriod.year) await issue(ctx.db, user.id, card);
    return null;
  },
});

/** Replaces the caller's QR: the old token, and every saved image or screenshot of it, stops working at once. */
export const reissue = mutation({
  args: t.Object({}),
  handler: async (ctx) => {
    const { user } = await requireMember(ctx);
    const card = await cardOf(ctx.db, user.id);
    if (!card) throw new ApiError("NOT_FOUND", "Buka kartu anggotamu terlebih dahulu.", 404);
    if (card.revokedAt) throw new ApiError("REVOKED", "Kartu ini diblokir pengurus. Hubungi admin GDGoC IPB.", 403);
    await ctx.db.update(memberCards).set({ token: newToken(), reissuedAt: Date.now() }).where(eq(memberCards.id, card.id));
    return null;
  },
});

/**
 * What a scanned QR shows (`/k/<token>`). Active staff, door helpers of a gathering running today, and the holder get
 * the whole card with the exact status; staff and helpers also get the gatherings they can check the holder into.
 * Anyone else gets the name, community tag and chapter year of a valid card (E10, decision 5), and one "invalid" for
 * every other status, so a token never confirms that an account exists.
 */
export const verify = query({
  args: t.Object({ token: t.String() }),
  handler: async (ctx, { token }) => {
    const card = cardTokenPattern.test(token)
      ? (await ctx.db.select().from(memberCards).where(eq(memberCards.token, token)).orderBy(asc(memberCards.creationTime), asc(memberCards.id)).limit(1))[0] ?? null
      : null;
    const holder = card && await accountAccess(ctx, card.ownerId);
    const now = Date.now(), status = cardStatus(card, holder, now);
    const access = await shownAccess(ctx);
    const member = access?.user.emailVerified && access.profile?.completedAt && access.active ? access : null;
    // Holders of `gatherings.manage` check people in at every gathering; door helpers at their own.
    const staff = Boolean(member?.permissions.has("gatherings.manage"));
    const doors = member ? await doorsFor(ctx.db, { id: member.user.id, staff }, now) : [];
    if (staff || doors.length) {
      const memberType = holder?.profile?.memberType;
      const atDoors = card ? await Promise.all(doors.map(async (gathering) => {
        const checkIn = unique(await ctx.db.select({ checkedInAt: checkIns.checkedInAt }).from(checkIns)
          .where(and(eq(checkIns.gatheringId, gathering.id), eq(checkIns.ownerId, card.ownerId))).limit(2), "check-in");
        return {
          id: gathering.id, title: gathering.title, venue: gathering.venue, checkedInAt: checkIn?.checkedInAt ?? null,
          inAudience: Boolean(memberType && gathering.audience.includes(memberType)),
        };
      })) : [];
      return { viewer: staff ? "staff" as const : "helper" as const, status, card: card && await fullCard(ctx.config, card, holder, status), gatherings: atDoors };
    }
    // The holder sees their own card whatever its status, deactivated or not.
    if (card && access?.user.emailVerified && access.profile?.completedAt && access.user.id === card.ownerId) {
      return { viewer: "self" as const, status, card: await fullCard(ctx.config, card, holder, status) };
    }
    const profile = holder?.profile;
    if (status !== "valid" || !card || !profile) return { viewer: "guest" as const, status: "invalid" as const, card: null };
    return {
      viewer: "guest" as const, status: "valid" as const,
      card: { name: profile.fullName, memberType: profile.memberType ?? null, division: profile.division ?? null, tagConfirmed: Boolean(profile.tagConfirmedAt), period: card.period },
    };
  },
});

/**
 * Holders of `cards.manage` block a member's card, or lift the block, under the member-management rule: only owners act
 * on accounts that change other people's access, and no one on an owner or on themselves. Logged as a `card` access change.
 */
export const setRevoked = mutation({
  args: t.Object({ ownerId: t.String(), revoked: t.Boolean() }),
  handler: async (ctx, { ownerId, revoked }) => {
    const actor = await requirePermission(ctx, "cards.manage");
    if (ownerId === actor.user.id) throw new ApiError("OWN_CARD", "Kamu tidak bisa memblokir kartumu sendiri.");
    const profile = await profileOf(ctx.db, ownerId);
    if (!profile?.completedAt) throw new ApiError("NOT_FOUND", "Member tidak ditemukan.", 404);
    if ((await accountAccess(ctx, ownerId))?.role === "owner") throw new ApiError("OWNER_CARD", "Kartu pemilik tidak bisa diblokir dari dashboard.", 403);
    await requireNotProtected(ctx, actor, ownerId, profile);
    const card = await cardOf(ctx.db, ownerId);
    if (!card) throw new ApiError("NOT_FOUND", "Anggota ini belum pernah membuka kartu anggotanya.", 404);
    if (Boolean(card.revokedAt) === revoked) return null;
    await ctx.db.update(memberCards).set(revoked ? { revokedAt: Date.now(), revokedBy: actor.user.id } : { revokedAt: null, revokedBy: null })
      .where(eq(memberCards.id, card.id));
    await logAccess(ctx, { actorId: actor.user.id, targetId: ownerId, change: "card", from: revoked ? "active" : "revoked", to: revoked ? "revoked" : "active" });
    return null;
  },
});

export const cardsRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/cards" })
  .post("/mine", serve(deps, mine), { body: mine.args, detail: { tags: ["Members"] } })
  .post("/ensure", serve(deps, ensure), { body: ensure.args, detail: { tags: ["Members"] } })
  .post("/reissue", serve(deps, reissue), { body: reissue.args, detail: { tags: ["Members"] } })
  .post("/verify", serve(deps, verify), { body: verify.args, detail: { tags: ["Members"] } })
  .post("/setRevoked", serve(deps, setRevoked), { body: setRevoked.args, detail: { tags: ["Members"] } });
