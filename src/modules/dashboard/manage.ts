import { inArray } from "drizzle-orm";
import { t } from "elysia";
import { validateStaffRole } from "../../../packages/shared/src/lib/onboarding";
import { memberTypes, roles } from "../../db/schema/members";
import { ApiError, mutation, type MutationCtx } from "../../functions";
import { literals } from "../../literals";
import { logAccess, tagValue } from "../access/access-log";
import { confirmedDivision, ownerIds, requireNotProtected, requirePermission } from "../access/permissions";
import { requireHolds } from "../access/role-policy";
import { syncBoardVisibility } from "../bogor-run/board";
import { requestBoardRebuild } from "../flags/board";
import { patchProfile } from "../members/counts";
import { editProfile, profileOf, profileValues } from "../members/members";

/** The member a staff change is about, who must have finished onboarding, and whether they are an owner. */
async function target(ctx: MutationCtx, ownerId: string) {
  const [profile, owners] = await Promise.all([profileOf(ctx.db, ownerId), ownerIds(ctx)]);
  if (!profile?.completedAt) throw new ApiError("NOT_FOUND", "Member tidak ditemukan.", 404);
  return { profile, owner: owners.has(ownerId) };
}

/**
 * Deactivates or reactivates a member. Deactivation keeps the account's roles but suspends every key they carry, takes
 * the member off the Bogor Run and Challenge boards, and takes away the Discord roles the site manages; reactivation
 * brings all of it back (the Bogor Run boards unless staff hid the player).
 */
export const setActive = mutation({
  args: t.Object({ ownerId: t.String(), active: t.Boolean() }),
  handler: async (ctx, { ownerId, active }) => {
    const actor = await requirePermission(ctx, "members.manage");
    if (ownerId === actor.user.id) throw new ApiError("FORBIDDEN", "Kamu tidak bisa mengubah status akunmu sendiri.", 403);
    const { profile, owner } = await target(ctx, ownerId);
    if (owner) throw new ApiError("FORBIDDEN", "Akun pemilik tidak bisa dinonaktifkan dari dashboard.", 403);
    await requireNotProtected(ctx, actor, ownerId, profile);
    if (!profile.deactivatedAt === active) return null;
    await patchProfile(ctx.db, profile.id, { deactivatedAt: active ? null : Date.now(), accessUpdatedBy: actor.user.id });
    await logAccess(ctx, { actorId: actor.user.id, targetId: ownerId, change: "active", from: active ? "deactivated" : "active", to: active ? "active" : "deactivated" });
    await syncBoardVisibility(ctx.db, ownerId, !active);
    await requestBoardRebuild(ctx);
    await ctx.scheduler.runAfter(0, "discordRoles.syncOwner", { ownerId });
    return null;
  },
});

/**
 * Staff set a member's community tag (Member, Core Team or BoD, with a division), the only way to set one other than
 * Member. Saving also confirms the tag, so saving it unchanged is how staff confirm a self-declared one. A confirmed Core
 * Team or BoD tag brings its division's tag roles, so changing which one counts as giving and taking those roles' keys.
 */
export const setMemberType = mutation({
  args: t.Object({ ownerId: t.String(), memberType: literals(memberTypes), division: t.String() }),
  handler: async (ctx, { ownerId, memberType, division: typed }) => {
    const actor = await requirePermission(ctx, "members.manage");
    const { profile } = await target(ctx, ownerId);
    const division = memberType === "member" ? null : typed.trim() || null;
    const errors = validateStaffRole({ memberType, division: division ?? "" });
    const [problem] = Object.values(errors);
    if (problem) throw new ApiError("VALIDATION", problem, 400, errors);
    const was = confirmedDivision(profile), will = confirmedDivision({ ...profile, memberType, division, tagConfirmedAt: 1 });
    const changing = was === will ? [] : [was, will].filter((name): name is string => Boolean(name));
    if (changing.length) {
      const tagged = await ctx.db.select({ permissions: roles.permissions }).from(roles).where(inArray(roles.tagDivision, changing));
      requireHolds(actor, tagged.flatMap((role) => role.permissions));
    }
    const from = tagValue(profile.memberType, profile.division), to = tagValue(memberType, division);
    await patchProfile(ctx.db, profile.id, { memberType, division, tagConfirmedAt: Date.now(), tagConfirmedBy: actor.user.id });
    if (from !== to) await logAccess(ctx, { actorId: actor.user.id, targetId: ownerId, change: "memberType", from, to });
    else if (!profile.tagConfirmedAt) await logAccess(ctx, { actorId: actor.user.id, targetId: ownerId, change: "tagConfirmed", from: "unconfirmed", to });
    // A confirmed tag brings its Discord roles (#243).
    await ctx.scheduler.runAfter(0, "discordRoles.syncOwner", { ownerId });
    return null;
  },
});

/**
 * Holders of `members.manage` correct a member's profile answers from the member page (gdgoc-web#235), under the rule of
 * the other tools there: only owners correct accounts that change other people's access, and no one an owner or
 * themselves (members edit their own on Profil). Onboarding's rules and the revision check apply, as in the member's own
 * edit. Each correction is logged with the fields it changed, not their values; a correction that changes nothing is not.
 */
export const correctProfile = mutation({
  args: t.Object({ ownerId: t.String(), revision: t.Number(), values: profileValues }),
  handler: async (ctx, { ownerId, revision, values }) => {
    const actor = await requirePermission(ctx, "members.manage");
    if (ownerId === actor.user.id) throw new ApiError("FORBIDDEN", "Ubah profilmu sendiri dari halaman Profil.", 403);
    const { profile, owner } = await target(ctx, ownerId);
    if (owner) throw new ApiError("FORBIDDEN", "Profil pemilik tidak bisa dikoreksi dari dashboard.", 403);
    await requireNotProtected(ctx, actor, ownerId, profile);
    const edit = await editProfile(ctx, profile, revision, values);
    const fields = edit.changed.join(",");
    if (fields) await logAccess(ctx, { actorId: actor.user.id, targetId: ownerId, change: "profile", from: fields, to: fields });
    return { revision: edit.profile.revision };
  },
});
