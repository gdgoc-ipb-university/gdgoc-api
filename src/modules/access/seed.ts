import { inArray } from "drizzle-orm";
import { t } from "elysia";
import { systemRoles } from "../../../packages/shared/src/lib/permissions";
import { roles } from "../../db/schema/members";
import { mutation } from "../../functions";

const systemKeys = systemRoles.map(({ system }) => system);

/** Install missing system roles without replacing staff edits or assigning roles to accounts. */
export const seedRoles = mutation({
  internal: true,
  args: t.Object({}),
  handler: async ({ db }) => {
    const rows = await db.select({ system: roles.system }).from(roles).where(inArray(roles.system, systemKeys));
    const installed = new Set(rows.map(({ system }) => system));
    if (installed.size !== rows.length) throw new Error("Duplicate system role in roles");
    const missing = systemRoles.filter(({ system }) => !installed.has(system));
    if (missing.length) {
      const updatedAt = Date.now();
      await db.insert(roles).values(missing.map((role) => ({ ...role, permissions: [...role.permissions], updatedAt, updatedBy: "" })));
    }
    return { created: missing.map(({ system }) => system) };
  },
});
