import { and, eq } from "drizzle-orm";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { isPermission, permissionCatalog, type Permission } from "../../../packages/shared/src/lib/permissions";
import { leagueParticipants } from "../../db/schema/league";
import { roles } from "../../db/schema/members";
import { unique } from "../../db/unique";
import type { QueryCtx } from "../../functions";
import { accountAccess, type AccountAccess } from "./permissions";

type Target = { kind: "user"; ownerId: string } | { kind: "role"; roleId: string | null };
type RoleRow = Pick<typeof roles.$inferSelect, "id" | "name" | "permissions">;
export type ViewSubject = (
  | { kind: "user"; ownerId: string; owner: boolean; category: "member" | "participant" | "account"; email: string }
  | { kind: "role"; roleId: string | null }
) & { name: string; permissions: ReadonlySet<Permission> };

export const roleSubjectFields = { id: roles.id, name: roles.name, permissions: roles.permissions };

/** Derive the role's keys directly from its row, including when the picker already loaded every role. */
export function asRoleSubject(role: RoleRow | null): Extract<ViewSubject, { kind: "role" }> {
  const permissions = new Set<Permission>();
  if (role) for (const key of role.permissions) if (isPermission(key)) permissions.add(key);
  return { kind: "role", roleId: role?.id ?? null, name: role?.name ?? "Member tanpa peran", permissions };
}

export async function viewSubject(ctx: QueryCtx, target: Target): Promise<ViewSubject | null> {
  if (target.kind === "role") {
    if (target.roleId === null) return asRoleSubject(null);
    if (target.roleId.includes("\0")) return null;
    const [role] = await ctx.db.select(roleSubjectFields).from(roles).where(eq(roles.id, target.roleId));
    return role ? asRoleSubject(role) : null;
  }
  const { ownerId } = target;
  if (ownerId.includes("\0")) return null;
  const account = await accountAccess(ctx, ownerId);
  if (!account) return null;
  const { profile, user, permissions } = account;
  // A completed member with a name is shown as that member regardless of league participation.
  const participant = profile?.completedAt && profile.fullName ? null : unique(await ctx.db
    .select({ fullName: leagueParticipants.fullName }).from(leagueParticipants)
    .where(and(eq(leagueParticipants.ownerId, ownerId), eq(leagueParticipants.season, leagueSeason))).limit(2), "participant for account and season");
  return {
    kind: "user", ownerId, owner: account.role === "owner", permissions, email: user.email,
    category: profile?.completedAt ? "member" : participant ? "participant" : "account",
    name: profile?.fullName || participant?.fullName || user.name,
  };
}

export function viewRefusal(actor: AccountAccess, subject: ViewSubject): string | null {
  if (subject.kind === "user" && subject.ownerId === actor.user.id) return "Kamu tidak bisa melihat sebagai dirimu sendiri.";
  if (subject.kind === "user" && subject.owner) return "Tampilan pemilik tidak bisa dibuka: pemilik memegang semua izin.";
  let labels = "";
  for (const key of subject.permissions) {
    if (!actor.permissions.has(key)) labels += `${labels ? ", " : ""}“${permissionCatalog[key].label}”`;
  }
  if (!labels) return null;
  const who = subject.kind === "user" ? `${subject.name}: ia memegang` : `peran “${subject.name}”: peran ini membawa`;
  return `Kamu tidak bisa melihat sebagai ${who} izin yang tidak kamu pegang: ${labels}.`;
}

/** Recheck against the signed-in account itself, never the account the active session view shows. */
export async function permittedView(ctx: QueryCtx, view: { actorId: string }, subject: ViewSubject | null): Promise<boolean> {
  if (!subject || ctx.identity?.subject !== view.actorId) return false;
  const actor = await accountAccess(ctx, view.actorId);
  return !!actor && actor.permissions.has("impersonate.view") && viewRefusal(actor, subject) === null;
}
