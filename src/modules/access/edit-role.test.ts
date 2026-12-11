import { afterAll, beforeAll, beforeEach, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { type ApiTest, apiTest } from "../../../test/api";
import { authUser } from "../../db/schema/auth";
import { accessLog, memberProfiles, roleAssignments, roles } from "../../db/schema/members";
import { remove, update } from "./roles";

let api: ApiTest;
const plain = { name: "Panitia", description: "", permissions: [], tagDivision: null };
const assignment = (roleId: string, ownerId: string) => ({ roleId, ownerId, assignedAt: 1, assignedBy: "staff" });
beforeAll(async () => {
  api = await apiTest();
  const at = new Date();
  await api.database.db.insert(authUser).values({ id: "staff", email: "staff@example.com", emailVerified: true, name: "Staff", createdAt: at, updatedAt: at });
  await api.database.db.insert(memberProfiles).values({ ownerId: "staff", fullName: "Staff", campus: "IPB", studyProgram: "CS", nextStep: 6, revision: 1, completedAt: 1, updatedAt: 1, memberType: "core", division: "Technical", tagConfirmedAt: 1 });
});
beforeEach(async () => {
  await api.run(async (db) => {
    await db.delete(accessLog);
    await db.delete(roleAssignments);
    await db.delete(roles);
    const fields = { ...plain, updatedAt: 1, updatedBy: "seed" };
    await db.insert(roles).values([
      { ...fields, id: "managers", name: "Technical managers", tagDivision: "Technical", permissions: ["roles.manage", "members.view"] },
      { ...fields, id: "league", name: "League", permissions: ["league.view", "retired.key"] },
      { ...fields, id: "builtin", name: "Bawaan", system: "builtin" },
    ]);
  });
});
afterAll(() => api.database.drop());

it("checks changed keys on an edit but all carried keys when giving or clearing a tag", async () => {
  const staff = api.withIdentity({ subject: "staff" });
  const edit = { ...plain, id: "league", description: " Humas ", permissions: ["league.view", "members.view"] };
  expect(await staff.mutation(update, edit)).toBeNull(); // renaming doesn't require league.view
  for (const fields of [{ permissions: [] }, { tagDivision: "Technical" }, { permissions: ["league.view", "members.view", "games.moderate"] }]) {
    await expect(staff.mutation(update, { ...edit, ...fields })).rejects.toMatchObject({ code: "FORBIDDEN" });
  }
  await expect(staff.mutation(remove, { id: "league" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await api.database.db.update(roles).set({ tagDivision: "Technical" }).where(eq(roles.id, "league"));
  // The actor now holds league.view via this tag and can clear it. The returned grant disappears immediately.
  await staff.mutation(update, edit);
  await expect(staff.mutation(update, { ...edit, tagDivision: "Technical" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await api.database.db.select({ from: accessLog.from, to: accessLog.to, detail: accessLog.detail }).from(accessLog).orderBy(accessLog.from)).toEqual([
    { from: "League", to: "Panitia", detail: "+members.view,description" }, { from: "Panitia", to: "Panitia", detail: "tag:" },
  ]);
});

it("never deletes a system role, retags a hand-assigned role, or renames over an existing role", async () => {
  const staff = api.withIdentity({ subject: "staff" });
  await api.database.db.insert(roleAssignments).values(assignment("builtin", "other"));
  await expect(staff.mutation(remove, { id: "builtin" })).rejects.toMatchObject({ code: "SYSTEM_ROLE" });
  await expect(staff.mutation(update, { ...plain, id: "builtin", tagDivision: "Technical" })).rejects.toMatchObject({ code: "ROLE_ASSIGNED" });
  await expect(staff.mutation(update, { ...plain, name: " technical   MANAGERS ", id: "builtin" })).rejects.toMatchObject({ code: "ROLE_NAME_TAKEN" });
  await expect(staff.mutation(remove, { id: "gone" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await api.database.db.select().from(accessLog)).toEqual([]);
});

it("rolls back losing the last management key, but permits deletion with an independent hand grant", async () => {
  const staff = api.withIdentity({ subject: "staff" });
  await expect(staff.mutation(update, { ...plain, id: "managers" })).rejects.toThrow("dari dirimu sendiri");
  await expect(staff.mutation(remove, { id: "managers" })).rejects.toThrow("dari dirimu sendiri");
  expect(await api.database.db.select().from(accessLog)).toEqual([]);
  await api.database.db.update(roles).set({ permissions: ["roles.manage"] }).where(eq(roles.id, "builtin"));
  await api.database.db.insert(roleAssignments).values([assignment("builtin", "staff"), assignment("managers", "other")]);
  expect(await staff.mutation(remove, { id: "managers" })).toBeNull();
  expect(await api.database.db.select({ roleId: roleAssignments.roleId }).from(roleAssignments)).toEqual([{ roleId: "builtin" }]);
  expect(await api.database.db.select({ change: accessLog.change, from: accessLog.from, to: accessLog.to, actor: accessLog.actorId }).from(accessLog)).toEqual([
    { change: "roleDeleted", from: "Technical managers", to: "1", actor: "staff" },
  ]);
});
