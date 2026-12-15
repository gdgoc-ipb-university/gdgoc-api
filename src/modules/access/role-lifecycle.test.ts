import { afterAll, beforeAll, beforeEach, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { t } from "elysia";
import { adminPermissions, normalizePermissions, systemRoles } from "../../../packages/shared/src/lib/permissions";
import { type ApiTest, apiTest } from "../../../test/api";
import { viewer } from "../../auth/functions";
import { authUser } from "../../db/schema/auth";
import { accessLog, memberProfiles, roleAssignments, roles } from "../../db/schema/members";
import { query } from "../../functions";
import { shownAccess } from "./permissions";
import { assign, unassign } from "./role-assignments";
import { get } from "./role-reads";
import { create, list, remove, update } from "./roles";
import { seedRoles } from "./seed";

// Ported from convex/roles.test.ts, "roles (#701)": the parts the other access tests don't already cover.
let api: ApiTest;
let owner: Pick<ApiTest, "query" | "mutation">;
const plain = { description: "", tagDivision: null };
const keysOf = query({ args: t.Object({}), handler: async (ctx) => [...(await shownAccess(ctx))?.permissions ?? []].sort() });
const keys = (subject: string) => api.withIdentity({ subject }).query(keysOf, {});
const systemRole = async (system: string) => (await api.database.db.select({ id: roles.id }).from(roles).where(eq(roles.system, system)))[0]!.id;
const accessUpdatedBy = async (ownerId: string) =>
  (await api.database.db.select({ by: memberProfiles.accessUpdatedBy }).from(memberProfiles).where(eq(memberProfiles.ownerId, ownerId)))[0]!.by;
type Entry = { change: string; targetId: string; from: string; to: string; detail?: string | null };
const line = ({ change, targetId, from, to, detail = null }: Entry) => JSON.stringify({ change, targetId, from, to, detail });
/** The role's log as a multiset: entries written in the same millisecond have no order to assert. */
const roleLog = async (roleId: string) => (await api.database.db.select({
  change: accessLog.change, targetId: accessLog.targetId, from: accessLog.from, to: accessLog.to, detail: accessLog.detail,
}).from(accessLog).where(eq(accessLog.roleId, roleId))).map(line).sort();
const entries = (...rows: Entry[]) => rows.map(line).sort();

beforeAll(async () => {
  api = await apiTest({ APPRECIATION_ADMIN_EMAILS: "owner@example.org" });
  owner = api.withIdentity({ subject: "owner" });
  const at = new Date();
  await api.run(async (db) => {
    const ids = ["owner", "rania", "media"];
    await db.insert(authUser).values(ids.map((id) => ({ id, name: id, email: `${id}@example.org`, emailVerified: true, createdAt: at, updatedAt: at })));
    await db.insert(memberProfiles).values(ids.map((ownerId) => ({
      ownerId, fullName: ownerId, campus: "IPB", studyProgram: "Ilmu Komputer", nextStep: 4 as const, revision: 1, updatedAt: 1, completedAt: 1,
      ...(ownerId === "media" ? { memberType: "core" as const, division: "Media & Creative", tagConfirmedAt: 1 } : { memberType: "member" as const }),
    })));
  });
});
beforeEach(async () => {
  await api.run(async (db) => {
    await db.delete(accessLog);
    await db.delete(roleAssignments);
    await db.delete(roles);
    await db.update(memberProfiles).set({ accessUpdatedBy: null });
  });
  await api.mutation(seedRoles, {});
});
afterAll(async () => { await api?.database.drop(); });

it("creates, lists, edits and deletes a role, and logs each change", async () => {
  const id = await owner.mutation(create, { name: "  Humas   Tech League ", description: " Publikasi lomba. ", permissions: ["league.manage"], tagDivision: null });
  const listed = await owner.query(list, {});
  // The seeded roles, flagged, and the new one, with the key `league.manage` needs ticked along.
  expect(listed.filter((role) => role.system)).toHaveLength(systemRoles.length);
  expect(listed.find((role) => role.id === id)).toMatchObject({
    name: "Humas Tech League", description: "Publikasi lomba.", permissions: normalizePermissions(["league.manage"]), tagDivision: null, system: false, members: 0,
  });
  expect(listed.map((role) => role.name)).toEqual(listed.map((role) => role.name).sort((a, b) => a.localeCompare(b, "id")));

  const edit = { id, name: "Humas", description: "Publikasi.", permissions: ["league.view", "members.view"], tagDivision: null };
  await owner.mutation(update, edit);
  expect(await owner.query(get, { id })).toMatchObject({ name: "Humas", permissions: normalizePermissions(edit.permissions), members: [], byTag: [] });
  await owner.mutation(update, edit);
  await owner.mutation(remove, { id });
  expect(await owner.query(get, { id })).toBeNull();
  await expect(owner.mutation(remove, { id })).rejects.toThrow("tidak ditemukan");
  expect(await roleLog(id)).toEqual(entries(
    { change: "roleCreated", targetId: "", from: "", to: "Humas Tech League" },
    { change: "roleUpdated", targetId: "", from: "Humas Tech League", to: "Humas", detail: "+members.view,-league.manage,description" },
    { change: "roleUpdated", targetId: "", from: "Humas", to: "Humas", detail: "" },
    { change: "roleDeleted", targetId: "", from: "Humas", to: "0" },
  ));
});

it("keeps a role's own name free when renaming it in another case, but not another role's", async () => {
  const id = await owner.mutation(create, { name: "Humas", ...plain, permissions: [] });
  await owner.mutation(update, { id, name: "HUMAS", ...plain, permissions: [] });
  expect(await owner.query(get, { id })).toMatchObject({ name: "HUMAS" });
  await expect(owner.mutation(update, { id, name: "Admin", ...plain, permissions: [] })).rejects.toThrow("Sudah ada peran bernama");
});

it("gives and takes a role, which opens and closes its keys at once, and logs both", async () => {
  const id = await owner.mutation(create, { name: "Panitia", ...plain, permissions: ["league.view"] });
  expect(await keys("rania")).toEqual([]);
  await owner.mutation(assign, { roleId: id, ownerId: "rania" });
  await owner.mutation(assign, { roleId: id, ownerId: "rania" });
  expect(await keys("rania")).toEqual(["league.view"]);
  expect(await owner.query(get, { id })).toMatchObject({ members: [{ ownerId: "rania", name: "rania", active: true }] });
  expect((await owner.query(list, {})).find((role) => role.id === id)).toMatchObject({ members: 1 });
  // Editing the role changes its holders' access at once.
  await owner.mutation(update, { id, name: "Panitia", ...plain, permissions: ["league.view", "league.documents.review"] });
  expect(await keys("rania")).toEqual(["league.documents.review", "league.view"]);
  await owner.mutation(unassign, { roleId: id, ownerId: "rania" });
  await owner.mutation(unassign, { roleId: id, ownerId: "rania" });
  expect(await keys("rania")).toEqual([]);
  // Deleting a role takes it from everyone holding it.
  await owner.mutation(assign, { roleId: id, ownerId: "rania" });
  await owner.mutation(remove, { id });
  expect(await keys("rania")).toEqual([]);
  expect(await api.database.db.select().from(roleAssignments).where(eq(roleAssignments.ownerId, "rania"))).toEqual([]);
  expect((await roleLog(id)).filter((row) => !row.includes("roleUpdated"))).toEqual(entries(
    { change: "roleCreated", targetId: "", from: "", to: "Panitia" },
    { change: "roleAssigned", targetId: "rania", from: "", to: "Panitia" },
    { change: "roleRemoved", targetId: "rania", from: "Panitia", to: "" },
    { change: "roleAssigned", targetId: "rania", from: "", to: "Panitia" },
    { change: "roleDeleted", targetId: "", from: "Panitia", to: "1" },
  ));
});

it("gives a role nobody holds by hand to a tag's holders when it takes a tag rule, and takes it back when cleared", async () => {
  const id = await owner.mutation(create, { name: "Juri", ...plain, permissions: ["games.moderate"] });
  expect(await keys("media")).not.toContain("games.moderate");
  await owner.mutation(update, { id, name: "Juri", description: "", tagDivision: "Media & Creative", permissions: ["games.moderate"] });
  expect(await keys("media")).toContain("games.moderate");
  expect(await keys("rania")).toEqual([]);
  expect(await roleLog(id)).toContainEqual(line({ change: "roleUpdated", targetId: "", from: "Juri", to: "Juri", detail: "tag:Media & Creative" }));
  await owner.mutation(update, { id, name: "Juri", ...plain, permissions: ["games.moderate"] });
  expect(await keys("media")).not.toContain("games.moderate");
});

it("names whoever gave or took a role last on the member's profile, and edits but never deletes a system role", async () => {
  const [admin, reviewer] = await Promise.all([systemRole("admin"), systemRole("appreciationReviewer")]);
  await owner.mutation(assign, { roleId: admin, ownerId: "rania" });
  await owner.mutation(assign, { roleId: reviewer, ownerId: "rania" });
  expect(await keys("rania")).toEqual([...adminPermissions].sort());
  expect(await api.withIdentity({ subject: "rania" }).query(viewer, {})).toMatchObject({ isAdmin: true, owner: false });
  expect(await accessUpdatedBy("rania")).toBe("owner");
  await api.database.db.update(memberProfiles).set({ accessUpdatedBy: null }).where(eq(memberProfiles.ownerId, "rania"));
  await owner.mutation(unassign, { roleId: admin, ownerId: "rania" });
  await owner.mutation(unassign, { roleId: reviewer, ownerId: "rania" });
  expect(await keys("rania")).toEqual([]);
  expect(await accessUpdatedBy("rania")).toBe("owner");

  await expect(owner.mutation(remove, { id: admin })).rejects.toThrow("Peran bawaan tidak bisa dihapus");
  await owner.mutation(update, { id: admin, name: "Pengurus", description: "Semua halaman pengurus.", permissions: ["members.view"], tagDivision: null });
  expect(await owner.query(get, { id: admin })).toMatchObject({ name: "Pengurus", system: true, permissions: ["members.view"] });
});
