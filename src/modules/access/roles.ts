import { and, count, eq, inArray, isNull, ne, or } from "drizzle-orm";
import { Elysia, t } from "elysia";
import { divisions } from "../../../packages/shared/src/lib/onboarding";
import { isPermission, normalizePermissions, roleLimits } from "../../../packages/shared/src/lib/permissions";
import { memberProfiles as p, roleAssignments, roles } from "../../db/schema/members";
import { ApiError, mutation, type MutationCtx, query } from "../../functions";
import { type RouteDeps, serve } from "../../routes";
import { logAccess } from "./access-log";
import { requirePermission } from "./permissions";
import { assign, unassign } from "./role-assignments";
import { requireHolds, requireKeepsManaging, requireRole } from "./role-policy";
import { candidates, get, memberRoles } from "./role-reads";

/** The Peran page: hand-given roles count assignments; tag roles count eligible profiles instead. */
export const list = query({
  args: t.Object({}),
  handler: async (ctx) => {
    await requirePermission(ctx, "roles.manage");
    const { db } = ctx;
    const direct = db.select({ roleId: roleAssignments.roleId, n: count().as("direct_count") })
      .from(roleAssignments).groupBy(roleAssignments.roleId).as("direct");
    const tagged = db.select({ division: p.division, n: count().as("tag_count") }).from(p)
      .where(and(ne(p.completedAt, 0), or(isNull(p.deactivatedAt), eq(p.deactivatedAt, 0)),
        ne(p.tagConfirmedAt, 0), inArray(p.memberType, ["core", "bod"])))
      .groupBy(p.division).as("tagged");
    const rows = await db.select({
      id: roles.id, name: roles.name, description: roles.description, permissions: roles.permissions,
      tagDivision: roles.tagDivision, system: roles.system, updatedAt: roles.updatedAt, direct: direct.n, tagged: tagged.n,
    }).from(roles).leftJoin(direct, eq(direct.roleId, roles.id)).leftJoin(tagged, eq(tagged.division, roles.tagDivision))
      .orderBy(roles.creationTime, roles.id);
    return rows.sort((a, b) => a.name.localeCompare(b.name, "id")).map(({ direct, tagged, ...role }) => ({
      ...role, permissions: role.permissions.filter(isPermission), system: Boolean(role.system),
      members: (role.tagDivision ? tagged : direct) ?? 0,
    }));
  },
});

const roleFields = t.Object({
  name: t.String(), description: t.String(), permissions: t.Array(t.String()), tagDivision: t.Union([t.String(), t.Null()]),
});

const cleanName = (name: string) => name.trim().replace(/\s+/g, " ");
const nameKey = (cleaned: string) => cleaned.toLocaleLowerCase("id-ID");

function cleanRole(args: typeof roleFields.static) {
  const name = cleanName(args.name), description = args.description.trim();
  if (!name) throw new ApiError("INVALID_ARGUMENT", "Isi nama peran.");
  if (name.length > roleLimits.name) throw new ApiError("INVALID_ARGUMENT", `Nama peran paling panjang ${roleLimits.name} karakter.`);
  if (nameKey(name) === "pemilik") throw new ApiError("INVALID_ARGUMENT", "“Pemilik” sudah dipakai untuk pemilik dari konfigurasi server. Pilih nama lain.");
  if (description.length > roleLimits.description) throw new ApiError("INVALID_ARGUMENT", `Deskripsi peran paling panjang ${roleLimits.description} karakter.`);
  if (args.tagDivision !== null && !divisions.some((division) => division === args.tagDivision)) {
    throw new ApiError("INVALID_ARGUMENT", "Pilih divisi yang tersedia untuk peran otomatis.");
  }
  return { name, description, permissions: normalizePermissions(args.permissions), tagDivision: args.tagDivision };
}

/** The serializable read covers concurrent inserts; use the same Indonesian name comparison for imported roles. */
async function requireFreeName({ db }: MutationCtx, name: string, except?: string) {
  const names = await db.select({ name: roles.name }).from(roles).where(except === undefined ? undefined : ne(roles.id, except));
  const key = nameKey(name);
  if (names.some((row) => nameKey(cleanName(row.name)) === key)) throw new ApiError("ROLE_NAME_TAKEN", `Sudah ada peran bernama “${name}”.`, 409);
  return names.length;
}

export const create = mutation({
  args: roleFields,
  handler: async (ctx, args) => {
    const actor = await requirePermission(ctx, "roles.manage");
    const role = cleanRole(args);
    requireHolds(actor, role.permissions);
    if (await requireFreeName(ctx, role.name) >= roleLimits.roles) {
      throw new ApiError("ROLE_LIMIT", `Paling banyak ${roleLimits.roles} peran. Hapus peran yang tidak dipakai lagi dulu.`, 409);
    }
    const [{ id }] = await ctx.db.insert(roles).values({ ...role, updatedBy: actor.user.id, updatedAt: Date.now() }).returning({ id: roles.id });
    await logAccess(ctx, { actorId: actor.user.id, targetId: "", change: "roleCreated", from: "", to: role.name, roleId: id });
    return id;
  },
});

export const update = mutation({
  args: t.Object({ id: t.String(), ...roleFields.properties }),
  handler: async (ctx, { id, ...args }) => {
    const actor = await requirePermission(ctx, "roles.manage");
    const old = await requireRole(ctx, id);
    const next = cleanRole(args);
    const added = next.permissions.filter((key) => !old.permissions.includes(key));
    const removed = old.permissions.filter(isPermission).filter((key) => !next.permissions.includes(key));
    const retagged = old.tagDivision !== next.tagDivision;
    requireHolds(actor, retagged ? [...old.permissions, ...next.permissions] : [...added, ...removed]);
    if (retagged && next.tagDivision) {
      const [direct] = await ctx.db.select({ id: roleAssignments.id }).from(roleAssignments).where(eq(roleAssignments.roleId, id)).limit(1);
      if (direct) throw new ApiError("ROLE_ASSIGNED", "Peran ini sudah diberikan langsung ke anggota. Cabut dulu dari mereka, atau buat peran baru untuk tag.", 409);
    }
    await requireFreeName(ctx, next.name, id);
    await ctx.db.update(roles).set({ ...next, updatedAt: Date.now(), updatedBy: actor.user.id }).where(eq(roles.id, id));
    if (old.permissions.includes("roles.manage") && (retagged || removed.includes("roles.manage"))) await requireKeepsManaging(ctx, actor);
    const detail = [...added.map((key) => `+${key}`), ...removed.map((key) => `-${key}`),
      ...(old.description !== next.description ? ["description"] : []), ...(retagged ? [`tag:${next.tagDivision ?? ""}`] : [])].join(",");
    await logAccess(ctx, { actorId: actor.user.id, targetId: "", change: "roleUpdated", from: old.name, to: next.name, roleId: id, detail });
    return null;
  },
});

export const remove = mutation({
  args: t.Object({ id: t.String() }),
  handler: async (ctx, { id }) => {
    const actor = await requirePermission(ctx, "roles.manage");
    const role = await requireRole(ctx, id);
    if (role.system) throw new ApiError("SYSTEM_ROLE", "Peran bawaan tidak bisa dihapus. Ubah izinnya jika perlu.", 409);
    requireHolds(actor, role.permissions);
    const deleted = ctx.db.$with("deleted").as(ctx.db.delete(roleAssignments).where(eq(roleAssignments.roleId, id)).returning({ id: roleAssignments.id }));
    const [{ n }] = await ctx.db.with(deleted).select({ n: count() }).from(deleted);
    await ctx.db.delete(roles).where(eq(roles.id, id));
    if (role.permissions.includes("roles.manage")) await requireKeepsManaging(ctx, actor);
    await logAccess(ctx, { actorId: actor.user.id, targetId: "", change: "roleDeleted", from: role.name, to: String(n), roleId: id });
    return null;
  },
});

export const rolesRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/roles" })
  .post("/list", serve(deps, list), { body: list.args, detail: { tags: ["Roles"] } })
  .post("/get", serve(deps, get), { body: get.args, detail: { tags: ["Roles"] } })
  .post("/candidates", serve(deps, candidates), { body: candidates.args, detail: { tags: ["Roles"] } })
  .post("/memberRoles", serve(deps, memberRoles), { body: memberRoles.args, detail: { tags: ["Roles"] } })
  .post("/create", serve(deps, create), { body: create.args, detail: { tags: ["Roles"] } })
  .post("/update", serve(deps, update), { body: update.args, detail: { tags: ["Roles"] } })
  .post("/remove", serve(deps, remove), { body: remove.args, detail: { tags: ["Roles"] } })
  .post("/assign", serve(deps, assign), { body: assign.args, detail: { tags: ["Roles"] } })
  .post("/unassign", serve(deps, unassign), { body: unassign.args, detail: { tags: ["Roles"] } });
