import { expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { systemRoles } from "../../../packages/shared/src/lib/permissions";
import { apiTest } from "../../../test/api";
import { roleAssignments, roles } from "../../db/schema/members";
import { seedRoles } from "./seed";

it("seeds each missing role once, preserving edits and granting no assignments", async () => {
  const api = await apiTest();
  try {
    const runs = await Promise.all([api.mutation(seedRoles, {}), api.mutation(seedRoles, {})]);
    const keys = systemRoles.map(({ system }) => system);
    expect(runs).toEqual(expect.arrayContaining([{ created: keys }, { created: [] }]));
    const installed = await api.database.db.select().from(roles);
    expect(installed).toHaveLength(keys.length);
    for (const role of systemRoles) {
      expect(installed.find(({ system }) => system === role.system)).toMatchObject({ tagDivision: null, ...role });
    }
    expect(await api.database.db.select().from(roleAssignments)).toEqual([]);

    await api.database.db.update(roles).set({ name: "Pengurus Inti", permissions: [] }).where(eq(roles.system, "admin"));
    await api.database.db.delete(roles).where(eq(roles.system, "appreciationTag"));
    expect(await api.mutation(seedRoles, {})).toEqual({ created: ["appreciationTag"] });
    expect(await api.database.db.select().from(roles).where(eq(roles.system, "admin"))).toMatchObject([{ name: "Pengurus Inti", permissions: [] }]);
    expect(await api.mutation(seedRoles, {})).toEqual({ created: [] });
  } finally {
    await api.database.drop();
  }
});
