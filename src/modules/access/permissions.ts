import { and, arrayOverlaps, eq, inArray, or } from "drizzle-orm";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { isPermission, permissionCatalog, permissions as catalog, type Permission, protectedPermissions } from "../../../packages/shared/src/lib/permissions";
import type { Tx } from "../../db/client";
import { isOwner } from "../../auth/accounts";
import { authUser } from "../../db/schema/auth";
import { leagueParticipants } from "../../db/schema/league";
import { memberProfiles, roleAssignments, roles, type viewAs } from "../../db/schema/members";
import { unique } from "../../db/unique";
import { ApiError, type QueryCtx } from "../../functions";
import { activeSessionView } from "./session-view";

type Profile = typeof memberProfiles.$inferSelect;
export type AccountAccess = {
  user: typeof authUser.$inferSelect;
  profile: Profile | null;
  role: "owner" | "member";
  active: boolean;
  permissions: ReadonlySet<Permission>;
};

export function confirmedDivision(profile: Profile) {
  return profile.tagConfirmedAt && (profile.memberType === "core" || profile.memberType === "bod") ? profile.division : null;
}

/** SQL membership predicate shared by access reads and the post-write self-lockout check. */
export function roleMembership(db: Tx, ownerId: string, profile: Profile | null) {
  const assigned = db.select({ id: roleAssignments.roleId }).from(roleAssignments).where(eq(roleAssignments.ownerId, ownerId));
  const division = profile && confirmedDivision(profile);
  return or(inArray(roles.id, assigned), division ? eq(roles.tagDivision, division) : undefined);
}

/**
 * The owners' account IDs, from the allowlist (one or two addresses), so a check over many profiles reads no account
 * per row. Better Auth stores emails lowercased, as the allowlist is.
 */
export async function ownerIds({ db, config }: QueryCtx) {
  if (!config.ownerEmails.length) return new Set<string>();
  const rows = await db.select({ id: authUser.id }).from(authUser)
    .where(and(inArray(authUser.email, config.ownerEmails), eq(authUser.emailVerified, true)));
  return new Set(rows.map(({ id }) => id));
}

/**
 * Whose roles carry any of `keys`, active or not, by assignment or by tag, as a test for many accounts at once. Reads
 * the roles carrying such a key and their assignments, so a list of members costs no read per row.
 */
export async function holdersOf({ db }: QueryCtx, keys: readonly Permission[]) {
  const held = await db.select({ id: roles.id, tagDivision: roles.tagDivision }).from(roles).where(arrayOverlaps(roles.permissions, [...keys]));
  const assigned = held.length
    ? await db.select({ ownerId: roleAssignments.ownerId }).from(roleAssignments).where(inArray(roleAssignments.roleId, held.map(({ id }) => id)))
    : [];
  const owners = new Set(assigned.map(({ ownerId }) => ownerId));
  const divisions = new Set(held.flatMap(({ tagDivision }) => (tagDivision ? [tagDivision] : [])));
  return (ownerId: string, profile: Profile | null) => owners.has(ownerId) || divisions.has((profile && confirmedDivision(profile)) || "");
}

/** Read the account, not its cached claims: verification, role edits and deactivation take effect on the next read. */
export async function accountAccess({ db, config }: QueryCtx, id: string): Promise<AccountAccess | null> {
  const account = unique(await db.select({ user: authUser, profile: memberProfiles }).from(authUser)
    .leftJoin(memberProfiles, eq(memberProfiles.ownerId, authUser.id)).where(eq(authUser.id, id)).limit(2), "profile for account");
  if (!account) return null;
  const { user, profile } = account;
  const owner = isOwner(user.email, user.emailVerified, config.ownerEmails);
  const active = owner || !profile?.deactivatedAt;
  const permissions = new Set<Permission>(owner ? catalog : []);
  if (!owner && user.emailVerified && active && profile?.completedAt) {
    const held = await db.select({ keys: roles.permissions }).from(roles).where(roleMembership(db, id, profile));
    for (const { keys } of held) for (const key of keys) if (isPermission(key)) permissions.add(key);
  }
  return { user, profile, role: owner ? "owner" : "member", active, permissions };
}

/**
 * The account requests act as, and the view it comes from while the session views as someone (ADR 0024). A view never
 * confers permissions its actor no longer holds; one no longer authorized falls back to the actor, for reads.
 */
export async function shownAccount(ctx: QueryCtx): Promise<{ access: AccountAccess; view: typeof viewAs.$inferSelect | null } | null> {
  if (!ctx.identity) return null;
  const real = await accountAccess(ctx, ctx.identity.subject);
  if (!real) return null;
  const session = ctx.identity.sessionId;
  const view = session && real.permissions.has("impersonate.view") ? await activeSessionView(ctx.db, session) : null;
  const viewed = view && await viewedAccess(ctx, real, view);
  return viewed ? { access: viewed, view } : { access: real, view: null };
}

/** Effective account for reads (`shownAccount` without the view). */
export async function shownAccess(ctx: QueryCtx): Promise<AccountAccess | null> {
  return (await shownAccount(ctx))?.access ?? null;
}

/**
 * The roles behind the shown account's keys, for `dashboard.viewer`: a role view's one role, else the account's own by
 * assignment and confirmed tag. None for owners, who hold every key without one, and for inactive or unfinished accounts.
 */
export async function heldRoles(ctx: QueryCtx, { access, view }: { access: AccountAccess; view: typeof viewAs.$inferSelect | null }) {
  if (access.role === "owner" || !access.active || !access.profile?.completedAt) return [];
  if (view?.mode === "role") return view.roleId ? ctx.db.select().from(roles).where(eq(roles.id, view.roleId)) : [];
  return ctx.db.select().from(roles).where(roleMembership(ctx.db, access.user.id, access.profile));
}

/** Null means this view is no longer authorized. Reads may fall back to the actor; downloads must not. */
export async function viewedAccess(ctx: QueryCtx, real: AccountAccess, view: typeof viewAs.$inferSelect): Promise<AccountAccess | null> {
  if (view.actorId !== real.user.id || !real.permissions.has("impersonate.view")) return null;
  if (view.mode === "user") {
    if (!view.targetId || view.targetId === real.user.id) return null;
    const target = await accountAccess(ctx, view.targetId);
    if (!target || target.role === "owner") return null;
    for (const key of target.permissions) if (!real.permissions.has(key)) return null;
    return target;
  }
  const permissions = new Set<Permission>();
  if (view.roleId !== null) {
    const [role] = await ctx.db.select({ keys: roles.permissions }).from(roles).where(eq(roles.id, view.roleId));
    if (!role) return null;
    for (const key of role.keys) {
      if (!isPermission(key)) continue;
      if (!real.permissions.has(key)) return null;
      if (real.profile?.completedAt && !real.profile.deactivatedAt) permissions.add(key);
    }
  }
  return { ...real, role: "member", active: !real.profile?.deactivatedAt, permissions };
}

export const unauthenticated = () => new ApiError("UNAUTHENTICATED", "Masuk kembali dengan akun Google untuk melanjutkan.", 401);
const deactivated = () => new ApiError("DEACTIVATED", "Akun ini sedang dinonaktifkan. Hubungi admin GDGoC IPB.", 403);

async function verifiedAccess(ctx: QueryCtx) {
  const access = await shownAccess(ctx);
  return access?.user.emailVerified ? access : null;
}

export async function requireMember(ctx: QueryCtx) {
  const access = await verifiedAccess(ctx);
  if (!access) throw unauthenticated();
  if (!access.profile?.completedAt) throw new ApiError("ONBOARDING", "Selesaikan perkenalan terlebih dahulu.", 403);
  if (!access.active) throw deactivated();
  return { ...access, profile: access.profile };
}

export async function requirePermission(ctx: QueryCtx, key: Permission) {
  const access = await requireMember(ctx);
  if (!access.permissions.has(key)) throw new ApiError("FORBIDDEN", `Akses ini hanya untuk pemegang izin “${permissionCatalog[key].label}”.`, 403);
  return access;
}

export const protectedRefusal = "Hanya pemilik yang bisa mengelola akun yang mengatur akses anggota lain.";

/**
 * Refuses an actor who is not an owner managing an account that changes other people's access (a holder of a key in
 * `protectedPermissions`): only owners deactivate, correct, block, clear or delete them.
 */
export async function requireNotProtected(ctx: QueryCtx, actor: Pick<AccountAccess, "role">, ownerId: string, profile: Profile | null) {
  if (actor.role !== "owner" && (await holdersOf(ctx, protectedPermissions))(ownerId, profile)) {
    throw new ApiError("FORBIDDEN", protectedRefusal, 403);
  }
}

/** League entrants need not be members. A user view uses the target's registration, not the viewer's. */
export async function participantAccess(ctx: QueryCtx) {
  const access = await verifiedAccess(ctx);
  if (!access) return null;
  const participant = unique(await ctx.db.select().from(leagueParticipants).where(and(
    eq(leagueParticipants.ownerId, access.user.id), eq(leagueParticipants.season, leagueSeason),
  )).limit(2), "participant for account and season");
  return { ...access, participant };
}

export async function requireLeagueAccount(ctx: QueryCtx) {
  const access = await participantAccess(ctx);
  if (!access) throw unauthenticated();
  if (!access.active) throw deactivated();
  return access;
}

export async function requireParticipant(ctx: QueryCtx) {
  const access = await requireLeagueAccount(ctx);
  if (!access.participant) throw new ApiError("PROFILE", "Lengkapi profil peserta Tech League terlebih dahulu.", 403);
  return { ...access, participant: access.participant };
}
