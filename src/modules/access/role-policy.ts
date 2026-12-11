import { and, arrayContains, eq } from "drizzle-orm";
import { isPermission, permissionCatalog, type Permission } from "../../../packages/shared/src/lib/permissions";
import { roles } from "../../db/schema/members";
import { ApiError, type MutationCtx } from "../../functions";
import { type AccountAccess, roleMembership } from "./permissions";

export async function requireRole({ db }: MutationCtx, id: string) {
  const [role] = await db.select().from(roles).where(eq(roles.id, id));
  if (!role) throw new ApiError("NOT_FOUND", "Peran ini tidak ditemukan. Mungkin baru saja dihapus.", 404);
  return role;
}

export function requireHolds(actor: AccountAccess, keys: readonly string[]) {
  const missing = new Set<Permission>();
  for (const key of keys) if (isPermission(key) && !actor.permissions.has(key)) missing.add(key);
  if (missing.size) {
    const labels = Array.from(missing, (key) => `“${permissionCatalog[key].label}”`).join(", ");
    throw new ApiError("FORBIDDEN", `Kamu tidak bisa memberi atau mencabut izin yang tidak kamu pegang: ${labels}.`, 403);
  }
}

/** Check the resulting grants inside the mutation: a refusal rolls back the role change as well. */
export async function requireKeepsManaging({ db }: MutationCtx, actor: AccountAccess) {
  if (actor.role === "owner") return;
  const [remaining] = await db.select({ id: roles.id }).from(roles).where(and(
    roleMembership(db, actor.user.id, actor.profile), arrayContains(roles.permissions, ["roles.manage"]),
  )).limit(1);
  if (!remaining) throw new ApiError("FORBIDDEN", "Kamu tidak bisa mencabut izin “Kelola peran” dari dirimu sendiri. Minta pemilik atau pengelola peran lain melakukannya.", 403);
}
