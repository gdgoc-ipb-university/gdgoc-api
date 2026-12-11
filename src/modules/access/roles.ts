import { and, count, eq, inArray, isNull, ne, or } from "drizzle-orm";
import { Elysia, t } from "elysia";
import { divisions } from "../../../packages/shared/src/lib/onboarding";
import { isPermission, normalizePermissions, type Permission, permissionCatalog, roleLimits } from "../../../packages/shared/src/lib/permissions";
import { memberProfiles as p, roleAssignments, roles } from "../../db/schema/members";
import { ApiError, mutation, type MutationCtx, query } from "../../functions";
import { type RouteDeps, serve } from "../../routes";
import { logAccess } from "./access-log";
import { requirePermission } from "./permissions";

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

function requireHolds(actor: { permissions: ReadonlySet<Permission> }, keys: readonly Permission[]) {
  const missing = keys.filter((key) => !actor.permissions.has(key));
  if (missing.length) {
    const labels = missing.map((key) => `“${permissionCatalog[key].label}”`).join(", ");
    throw new ApiError("FORBIDDEN", `Kamu tidak bisa memberi atau mencabut izin yang tidak kamu pegang: ${labels}.`, 403);
  }
}

/** The serializable read covers concurrent inserts; use the same Indonesian name comparison for imported roles. */
async function requireFreeName({ db }: MutationCtx, name: string) {
  const names = await db.select({ name: roles.name }).from(roles);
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

export const rolesRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/roles" })
  .post("/list", serve(deps, list), { body: list.args, detail: { tags: ["Roles"] } })
  .post("/create", serve(deps, create), { body: create.args, detail: { tags: ["Roles"] } });
