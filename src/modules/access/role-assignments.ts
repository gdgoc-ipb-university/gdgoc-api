import { and, eq } from "drizzle-orm";
import { t } from "elysia";
import { isOwner } from "../../auth/accounts";
import { authUser } from "../../db/schema/auth";
import { memberProfiles, roleAssignments } from "../../db/schema/members";
import { unique } from "../../db/unique";
import { ApiError, mutation } from "../../functions";
import { logAccess } from "./access-log";
import { requirePermission } from "./permissions";
import { requireHolds, requireKeepsManaging, requireRole } from "./role-policy";

const args = t.Object({ roleId: t.String(), ownerId: t.String() });

export const assign = mutation({
  args,
  handler: async (ctx, { roleId, ownerId }) => {
    const actor = await requirePermission(ctx, "roles.manage");
    const role = await requireRole(ctx, roleId);
    if (role.tagDivision) throw new ApiError("INVALID_ARGUMENT", `Peran ini otomatis untuk Core Team dan BoD ${role.tagDivision} yang tagnya terkonfirmasi, jadi tidak diberikan langsung.`);
    requireHolds(actor, role.permissions);
    const { db } = ctx;
    const target = unique(await db.select({ id: memberProfiles.id, completed: memberProfiles.completedAt, inactive: memberProfiles.deactivatedAt,
      email: authUser.email, verified: authUser.emailVerified }).from(memberProfiles)
      .innerJoin(authUser, eq(authUser.id, memberProfiles.ownerId)).where(eq(memberProfiles.ownerId, ownerId)).limit(2), "profile for account");
    if (!target?.completed) throw new ApiError("NOT_FOUND", "Member tidak ditemukan.", 404);
    if (isOwner(target.email, target.verified, ctx.config.ownerEmails)) throw new ApiError("INVALID_ARGUMENT", "Pemilik sudah memegang semua izin lewat konfigurasi server.");
    if (target.inactive) throw new ApiError("INVALID_ARGUMENT", "Aktifkan kembali akun ini sebelum memberinya peran.");
    const [existing] = await db.select({ id: roleAssignments.id }).from(roleAssignments)
      .where(and(eq(roleAssignments.ownerId, ownerId), eq(roleAssignments.roleId, roleId))).limit(1);
    if (existing) return null;
    const actorId = actor.user.id;
    await db.insert(roleAssignments).values({ ownerId, roleId, assignedBy: actorId, assignedAt: Date.now() });
    await db.update(memberProfiles).set({ accessUpdatedBy: actorId }).where(eq(memberProfiles.id, target.id));
    await logAccess(ctx, { actorId, targetId: ownerId, change: "roleAssigned", from: "", to: role.name, roleId });
    return null;
  },
});

export const unassign = mutation({
  args,
  handler: async (ctx, { roleId, ownerId }) => {
    const actor = await requirePermission(ctx, "roles.manage");
    const role = await requireRole(ctx, roleId);
    const { db } = ctx;
    const grant = and(eq(roleAssignments.ownerId, ownerId), eq(roleAssignments.roleId, roleId));
    const [existing] = await db.select({ id: roleAssignments.id }).from(roleAssignments).where(grant).limit(1);
    if (!existing) return null;
    requireHolds(actor, role.permissions);
    await db.delete(roleAssignments).where(grant);
    const actorId = actor.user.id;
    if (ownerId === actorId && role.permissions.includes("roles.manage")) await requireKeepsManaging(ctx, actor);
    unique(await db.update(memberProfiles).set({ accessUpdatedBy: actorId }).where(eq(memberProfiles.ownerId, ownerId))
      .returning({ id: memberProfiles.id }), "profile for account");
    await logAccess(ctx, { actorId, targetId: ownerId, change: "roleRemoved", from: role.name, to: "", roleId });
    return null;
  },
});
