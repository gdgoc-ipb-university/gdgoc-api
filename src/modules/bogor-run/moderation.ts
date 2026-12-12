import { eq, inArray } from "drizzle-orm";
import { t } from "elysia";
import { protectedPermissions } from "../../../packages/shared/src/lib/permissions";
import { isOwner } from "../../auth/accounts";
import { authUser } from "../../db/schema/auth";
import { gameBests, gamePlayers } from "../../db/schema/bogor-run";
import { memberProfiles } from "../../db/schema/members";
import { unique } from "../../db/unique";
import { ApiError, mutation, type QueryCtx } from "../../functions";
import { type AccountAccess, holdersOf, protectedRefusal, requirePermission } from "../access/permissions";
import { syncBoardVisibility } from "./board";
import { notifyBoard } from "./notice";

type Moderated = { id: string; owner: boolean; protected: boolean };
type HiddenBy = "owner" | "admin";

/**
 * Moderation follows dashboard.setActive: nobody acts on themselves; owners on anyone else; holders of `games.moderate`
 * on everyone but owners and accounts that change other people's access (`protectedAccounts`). Only an owner undoes a
 * hide an owner set. Returns the refusal, or null when allowed.
 */
function moderationRefusal(actor: { id: string; owner: boolean }, target: Moderated, undo: HiddenBy | null) {
  if (actor.id === target.id) return "Kamu tidak bisa menyembunyikan atau menampilkan skormu sendiri.";
  if (actor.owner) return null;
  if (target.owner) return "Hanya pemilik yang bisa menyembunyikan atau menampilkan skor pemilik.";
  if (target.protected) return protectedRefusal;
  if (undo === "owner") return "Pemain ini disembunyikan pemilik, jadi hanya pemilik yang bisa menampilkannya lagi.";
  return null;
}

/** One lookup per table for the whole board. The flags offered on a row use the same rules as setHidden. */
export async function moderation(ctx: QueryCtx, access: AccountAccess, ids: string[]) {
  const actor = { id: access.user.id, owner: access.role === "owner" };
  const wanted = [...new Set(ids)];
  const users = await ctx.db.select({ id: authUser.id, name: authUser.name, email: authUser.email, verified: authUser.emailVerified })
    .from(authUser).where(inArray(authUser.id, wanted));
  const profiles = await ctx.db.select().from(memberProfiles).where(inArray(memberProfiles.ownerId, wanted));
  const byId = new Map(users.map((row) => [row.id, row]));
  const byOwner = new Map(profiles.map((row) => [row.ownerId, row]));
  const protectedAccount = actor.owner ? () => false : await holdersOf(ctx, protectedPermissions);
  return (id: string) => {
    const user = byId.get(id), profile = byOwner.get(id) ?? null;
    const owner = !!user && isOwner(user.email, user.verified, ctx.config.ownerEmails);
    const target = { id, owner, protected: protectedAccount(id, profile) };
    return {
      inactive: !owner && Boolean(profile?.deactivatedAt),
      name: profile?.fullName || user?.name || "",
      refusal: (undo: HiddenBy | null) => moderationRefusal(actor, target, undo),
    };
  };
}

export const setHidden = mutation({
  args: t.Object({ entryId: t.String(), hidden: t.Boolean() }),
  handler: async (ctx, { entryId, hidden }) => {
    const actor = await requirePermission(ctx, "games.moderate");
    const { db } = ctx;
    const [entry] = await db.select().from(gameBests).where(eq(gameBests.id, entryId));
    if (!entry) throw new ApiError("NOT_FOUND", "Skor ini tidak ditemukan.", 404);
    const { ownerId } = entry;
    const player = unique(await db.select().from(gamePlayers).where(eq(gamePlayers.ownerId, ownerId)).limit(2), "game player");
    const target = (await moderation(ctx, actor, [ownerId]))(ownerId);
    const refusal = target.refusal(!hidden && player?.hiddenAt ? player.hiddenByRole ?? "admin" : null);
    if (refusal) throw new ApiError("FORBIDDEN", refusal, 403);
    if (!hidden && !player?.hiddenAt && target.inactive) {
      throw new ApiError("INACTIVE", "Akun pemain ini sedang dinonaktifkan. Skornya tampil lagi setelah akunnya diaktifkan kembali.", 409);
    }
    // Repeating a hide must never replace the original moderator or downgrade an owner's decision.
    if (hidden && !player?.hiddenAt) {
      const record = { hiddenAt: Date.now(), hiddenBy: actor.user.id, hiddenByRole: actor.role === "owner" ? "owner" as const : "admin" as const };
      if (player) await db.update(gamePlayers).set(record).where(eq(gamePlayers.id, player.id));
      else await db.insert(gamePlayers).values({ ownerId, ...record });
    } else if (!hidden && player?.hiddenAt) {
      await db.update(gamePlayers).set({ hiddenAt: null, restoredAt: Date.now(), restoredBy: actor.user.id }).where(eq(gamePlayers.id, player.id));
    }
    await syncBoardVisibility(db, ownerId, target.inactive);
    await notifyBoard(db);
    return null;
  },
});
