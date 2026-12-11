import { eq, inArray, or } from "drizzle-orm";
import { isPermission, permissionCatalog, permissions as catalog, type Permission } from "../../../packages/shared/src/lib/permissions";
import { isOwner } from "../../auth/accounts";
import { authUser } from "../../db/schema/auth";
import { memberProfiles, roleAssignments, roles, viewAs } from "../../db/schema/members";
import { unique } from "../../db/unique";
import { ApiError, type QueryCtx } from "../../functions";

type Profile = typeof memberProfiles.$inferSelect;
export type AccountAccess = {
  user: typeof authUser.$inferSelect;
  profile: Profile | null;
  role: "owner" | "member";
  active: boolean;
  permissions: ReadonlySet<Permission>;
};

function confirmedDivision(profile: Profile) {
  return profile.tagConfirmedAt && (profile.memberType === "core" || profile.memberType === "bod") ? profile.division : null;
}

/** Read the account, not its cached claims: verification, role edits and deactivation take effect on the next read. */
async function accountAccess({ db, config }: QueryCtx, id: string): Promise<AccountAccess | null> {
  const account = unique(await db.select({ user: authUser, profile: memberProfiles }).from(authUser)
    .leftJoin(memberProfiles, eq(memberProfiles.ownerId, authUser.id)).where(eq(authUser.id, id)).limit(2), "profile for account");
  if (!account) return null;
  const { user, profile } = account;
  const owner = isOwner(user.email, user.emailVerified, config.ownerEmails);
  const active = owner || !profile?.deactivatedAt;
  const permissions = new Set<Permission>(owner ? catalog : []);
  if (!owner && user.emailVerified && active && profile?.completedAt) {
    const assigned = db.select({ id: roleAssignments.roleId }).from(roleAssignments).where(eq(roleAssignments.ownerId, id));
    const division = confirmedDivision(profile);
    // Select from roles, not assignments: a role held by both paths counts only once.
    const held = await db.select({ keys: roles.permissions }).from(roles)
      .where(or(inArray(roles.id, assigned), division ? eq(roles.tagDivision, division) : undefined));
    for (const { keys } of held) for (const key of keys) if (isPermission(key)) permissions.add(key);
  }
  return { user, profile, role: owner ? "owner" : "member", active, permissions };
}

/** Effective account for reads. A view never confers permissions its actor no longer holds (ADR 0024). */
export async function shownAccess(ctx: QueryCtx): Promise<AccountAccess | null> {
  if (!ctx.identity) return null;
  const real = await accountAccess(ctx, ctx.identity.subject);
  const session = ctx.identity.sessionId;
  if (!session || !real?.permissions.has("impersonate.view")) return real;
  const view = unique(await ctx.db.select().from(viewAs).where(eq(viewAs.sessionId, session)).limit(2), "view for session");
  if (!view || view.actorId !== real.user.id || view.expiresAt <= Date.now()) return real;
  if (view.mode === "user") {
    if (!view.targetId || view.targetId === real.user.id) return real;
    const target = await accountAccess(ctx, view.targetId);
    if (!target || target.role === "owner") return real;
    for (const key of target.permissions) if (!real.permissions.has(key)) return real;
    return target;
  }
  const permissions = new Set<Permission>();
  if (view.roleId !== null) {
    const [role] = await ctx.db.select({ keys: roles.permissions }).from(roles).where(eq(roles.id, view.roleId));
    if (!role) return real;
    for (const key of role.keys) {
      if (!isPermission(key)) continue;
      if (!real.permissions.has(key)) return real;
      if (real.profile?.completedAt && !real.profile.deactivatedAt) permissions.add(key);
    }
  }
  return { ...real, role: "member", active: !real.profile?.deactivatedAt, permissions };
}

export async function requirePermission(ctx: QueryCtx, key: Permission) {
  const access = await shownAccess(ctx);
  if (!access?.user.emailVerified) throw new ApiError("UNAUTHENTICATED", "Masuk kembali dengan akun Google untuk melanjutkan.", 401);
  if (!access.profile?.completedAt) throw new ApiError("ONBOARDING", "Selesaikan perkenalan terlebih dahulu.", 403);
  if (!access.active) throw new ApiError("DEACTIVATED", "Akun ini sedang dinonaktifkan. Hubungi admin GDGoC IPB.", 403);
  if (!access.permissions.has(key)) throw new ApiError("FORBIDDEN", `Akses ini hanya untuk pemegang izin “${permissionCatalog[key].label}”.`, 403);
  return access;
}
