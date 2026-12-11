import { and, count, eq, inArray, isNull, ne, or } from "drizzle-orm";
import { Elysia, t } from "elysia";
import { isPermission } from "../../../packages/shared/src/lib/permissions";
import { memberProfiles as p, roleAssignments, roles } from "../../db/schema/members";
import { query } from "../../functions";
import { type RouteDeps, serve } from "../../routes";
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

export const rolesRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/roles" })
  .post("/list", serve(deps, list), { body: list.args, detail: { tags: ["Roles"] } });
