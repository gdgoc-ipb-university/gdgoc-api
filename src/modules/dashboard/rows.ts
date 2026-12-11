import { inArray, or } from "drizzle-orm";
import { isPermission, type Permission, permissions as everyPermission, protectedPermissions } from "../../../packages/shared/src/lib/permissions";
import { isOwner } from "../../auth/accounts";
import { authUser } from "../../db/schema/auth";
import { discordLinks } from "../../db/schema/discord";
import { memberCards, memberProfiles, roleAssignments, roles } from "../../db/schema/members";
import type { QueryCtx } from "../../functions";
import { confirmedDivision } from "../access/permissions";
import { photoUrl } from "../members/photos";

// Build the current page in batches, including only roles assigned to its holders or attached to their confirmed divisions.

type Profile = typeof memberProfiles.$inferSelect;
const byName = (a: string, b: string) => a.localeCompare(b, "id");

export async function memberRows(ctx: QueryCtx, profiles: Profile[]) {
  if (!profiles.length) return [];
  const { db, config } = ctx;
  const ids = profiles.map(({ ownerId }) => ownerId);
  const [users, cards, links, assignments] = await Promise.all([
    db.select({ id: authUser.id, email: authUser.email, emailVerified: authUser.emailVerified, image: authUser.image }).from(authUser).where(inArray(authUser.id, ids)),
    db.select({ ownerId: memberCards.ownerId, number: memberCards.number, revokedAt: memberCards.revokedAt }).from(memberCards).where(inArray(memberCards.ownerId, ids)),
    db.select().from(discordLinks).where(inArray(discordLinks.ownerId, ids)),
    db.select({ ownerId: roleAssignments.ownerId, roleId: roleAssignments.roleId }).from(roleAssignments).where(inArray(roleAssignments.ownerId, ids)),
  ]);
  const roleIds = [...new Set(assignments.map(({ roleId }) => roleId))];
  const divisions = [...new Set(profiles.map(confirmedDivision).filter((division): division is string => Boolean(division)))];
  const roleRows = roleIds.length || divisions.length ? await db.select().from(roles).where(or(
    inArray(roles.id, roleIds), inArray(roles.tagDivision, divisions),
  )) : [];
  const userOf = new Map(users.map((user) => [user.id, user]));
  const cardOf = new Map(cards.map((card) => [card.ownerId, card]));
  const linkOf = new Map(links.map((link) => [link.ownerId, link]));
  const roleById = new Map(roleRows.map((role) => [role.id, role]));
  const assigned = new Map<string, Set<string>>();
  for (const { ownerId, roleId } of assignments) assigned.set(ownerId, (assigned.get(ownerId) ?? new Set()).add(roleId));
  return Promise.all(profiles.map(async (profile) => {
    const user = userOf.get(profile.ownerId), card = cardOf.get(profile.ownerId), discord = linkOf.get(profile.ownerId);
    // Owners come from the server's allowlist; everyone else's access is their roles (gdgoc-web#702).
    const role = user && isOwner(user.email, user.emailVerified, config.ownerEmails) ? "owner" as const : "member" as const;
    const active = role === "owner" || !profile.deactivatedAt;
    const byHand = [...assigned.get(profile.ownerId) ?? []].flatMap((id) => roleById.get(id) ?? []);
    const division = confirmedDivision(profile);
    const held = [...byHand, ...(division ? roleRows.filter((each) => each.tagDivision === division) : [])];
    // The keys held now, from every role: none while deactivated or unfinished, all for an owner.
    const keys = new Set<Permission>(role === "owner" ? everyPermission
      : active && profile.completedAt ? held.flatMap((each) => each.permissions).filter(isPermission) : []);
    return {
      ownerId: profile.ownerId, fullName: profile.fullName, campus: profile.campus, studyProgram: profile.studyProgram,
      // For core team to check the intake's follow and twibbon (gdgoc-web#212), and when the username last changed (#235).
      instagram: profile.instagram ?? "", instagramChangedAt: profile.instagramChangedAt ?? null,
      email: user?.email ?? "", role, active, joinedAt: profile.completedAt ?? profile.creationTime,
      memberType: profile.memberType ?? null, division: profile.division ?? null,
      // The roles given by hand, by name; tag roles follow from the community tag beside them.
      roles: byHand.map((each) => each.name).sort(byName),
      permissions: everyPermission.filter((key) => keys.has(key)),
      // Roles carrying a key that changes other people's access, active or not: only owners manage the account.
      protected: role !== "owner" && held.some((each) => each.permissions.some((key) => (protectedPermissions as readonly string[]).includes(key))),
      joinedVia: profile.joinedVia ?? null,
      tagConfirmed: Boolean(profile.tagConfirmedAt),
      card: card ? { number: card.number, revoked: Boolean(card.revokedAt) } : null,
      photo: await photoUrl(config, profile, user?.image), photoUploaded: Boolean(profile.photoStorageId),
      // The linked Discord account (gdgoc-web#242), with the managed roles after the last role sync (#243).
      discord: discord ? {
        username: discord.username ?? null, linkedAt: discord.linkedAt, joinStatus: discord.joinStatus, lastError: discord.lastError ?? null,
        roles: discord.roles ?? null, rolesSyncedAt: discord.rolesSyncedAt ?? null, roleError: discord.roleError ?? null,
      } : null,
    };
  }));
}
