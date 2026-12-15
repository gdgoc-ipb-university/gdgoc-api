import { afterAll, beforeAll, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { t } from "elysia";
import { type ApiTest, apiTest } from "../../../test/api";
import { viewer } from "../../auth/functions";
import { authUser } from "../../db/schema/auth";
import { accessLog, memberProfiles, roleAssignments, roles } from "../../db/schema/members";
import { query } from "../../functions";
import { shownAccess } from "./permissions";
import { assign, unassign } from "./role-assignments";
import { get } from "./role-reads";
import { list, remove, update } from "./roles";
import { seedRoles } from "./seed";

// Ported from convex/roles.test.ts and convex/access.test.ts, "no escalation": the cases the other access tests don't
// already cover. No owner is configured, as before any owner has signed in.
let api: ApiTest;
const holdsOut = "tidak kamu pegang";
const selfLock = "dari dirimu sendiri";
const plain = { description: "", tagDivision: null };
const keysOf = query({ args: t.Object({}), handler: async (ctx) => [...(await shownAccess(ctx))?.permissions ?? []].sort() });
const as = (subject: string) => api.withIdentity({ subject });
const systemRole = async (system: string) => (await api.database.db.select({ id: roles.id }).from(roles).where(eq(roles.system, system)))[0]!.id;
/** Each holder gets a role of its own with these keys, given straight in the database. */
const holders: Record<string, string[]> = {
  manager: ["roles.manage", "members.view"], first: ["roles.manage"], second: ["roles.manage"],
  rolesOnly: ["roles.manage"], reviewer: ["roles.manage", "appreciations.review"],
};

beforeAll(async () => {
  api = await apiTest();
  const at = new Date();
  const ids = [...Object.keys(holders), "target"];
  await api.run(async (db) => {
    await db.insert(authUser).values(ids.map((id) => ({ id, name: id, email: `${id}@example.org`, emailVerified: true, createdAt: at, updatedAt: at })));
    await db.insert(memberProfiles).values(ids.map((ownerId) => ({
      ownerId, fullName: ownerId, campus: "IPB", studyProgram: "Ilmu Komputer", nextStep: 4 as const, revision: 1, updatedAt: 1, completedAt: 1, memberType: "member" as const,
    })));
    const fields = { description: "", updatedAt: 1, updatedBy: "test" };
    await db.insert(roles).values([
      ...Object.entries(holders).map(([id, permissions]) => ({ ...fields, id, name: `Peran ${id}`, permissions })),
      { ...fields, id: "liga", name: "Liga", permissions: ["league.view"] },
    ]);
    await db.insert(roleAssignments).values(Object.keys(holders).map((id) => ({ ownerId: id, roleId: id, assignedBy: "test", assignedAt: 1 })));
  });
  await api.mutation(seedRoles, {});
});
afterAll(async () => { await api?.database.drop(); });

it("counts setting or clearing a tag rule as giving or taking the role", async () => {
  const manager = as("manager");
  const edit = { id: "liga", name: "Liga", description: "", permissions: ["league.view"] };
  await expect(manager.mutation(update, { ...edit, tagDivision: "Technical" })).rejects.toThrow(`${holdsOut}: “Lihat Tech League”`);
  await api.database.db.update(roles).set({ tagDivision: "Technical" }).where(eq(roles.id, "liga"));
  await expect(manager.mutation(update, { ...edit, tagDivision: null })).rejects.toThrow(`${holdsOut}: “Lihat Tech League”`);
  await expect(manager.mutation(update, { ...edit, tagDivision: "Media & Creative" })).rejects.toThrow(holdsOut);
  expect(await manager.query(get, { id: "liga" })).toMatchObject({ tagDivision: "Technical" });
  expect(await api.database.db.select().from(accessLog).where(eq(accessLog.roleId, "liga"))).toEqual([]);
});

it("never leaves no one able to manage roles, even before any owner has signed in", async () => {
  const first = as("first"), second = as("second");
  await second.mutation(unassign, { roleId: "first", ownerId: "first" });
  await expect(first.query(list, {})).rejects.toThrow("pemegang izin “Kelola peran”");
  for (const call of [
    () => second.mutation(unassign, { roleId: "second", ownerId: "second" }),
    () => second.mutation(update, { id: "second", name: "Lepas", ...plain, permissions: [] }),
    () => second.mutation(remove, { id: "second" }),
  ]) await expect(call()).rejects.toThrow(selfLock);
  expect(await second.query(keysOf, {})).toEqual(["roles.manage"]);
  expect(await second.query(get, { id: "second" })).toMatchObject({ name: "Peran second", permissions: ["roles.manage"], members: [expect.objectContaining({ ownerId: "second" })] });
});

it("gives a system role only with every key it carries", async () => {
  const target = { ownerId: "target" };
  await expect(as("rolesOnly").mutation(assign, { ...target, roleId: await systemRole("appreciationReviewer") })).rejects.toThrow(`${holdsOut}: “Tinjau apresiasi”`);
  expect(await as("target").query(viewer, {})).toMatchObject({ isAdmin: false });
  await as("reviewer").mutation(assign, { ...target, roleId: await systemRole("appreciationReviewer") });
  expect(await as("target").query(viewer, {})).toMatchObject({ isAdmin: true });
  // Admin brings keys the reviewer doesn't hold, so they can't make anyone an admin.
  await expect(as("reviewer").mutation(assign, { ...target, roleId: await systemRole("admin") })).rejects.toThrow(holdsOut);
  expect(await as("target").query(keysOf, {})).toEqual(["appreciations.review"]);
});
