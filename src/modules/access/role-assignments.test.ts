import { afterAll, beforeAll, beforeEach, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { type ApiTest, apiTest } from "../../../test/api";
import { viewer } from "../../auth/functions";
import { authUser } from "../../db/schema/auth";
import { accessLog, memberProfiles, roleAssignments, roles } from "../../db/schema/members";
import { assign, unassign } from "./role-assignments";

let t: ApiTest;
const review = { roleId: "review", ownerId: "member" };
const self = { roleId: "manage", ownerId: "manager" };
const seed = { assignedAt: 1, assignedBy: "seed" };

beforeAll(async () => {
  t = await apiTest({ APPRECIATION_ADMIN_EMAILS: "owner@example.com" });
  await t.run(async (db) => {
    const ids = ["owner", "manager", "member", "inactive", "new"];
    const at = new Date();
    await db.insert(authUser).values(ids.map((id) => ({ id, email: `${id}@example.com`, emailVerified: true, name: id, createdAt: at, updatedAt: at })));
    await db.insert(memberProfiles).values(ids.map((ownerId) => ({ ownerId, fullName: ownerId, campus: "IPB", studyProgram: "Ilmu Komputer", nextStep: 4 as const,
      revision: 1, updatedAt: 1, completedAt: ownerId === "new" ? null : 1, deactivatedAt: ownerId === "inactive" ? 2 : null })));
    const common = { description: "", updatedBy: "seed", updatedAt: 1 };
    await db.insert(roles).values([
      { ...common, id: "manage", name: "Pengelola", permissions: ["roles.manage"] },
      { ...common, id: "backup", name: "Pengelola kedua", permissions: ["roles.manage"] },
      { ...common, id: "review", name: "Peninjau", permissions: ["appreciations.review"] },
      { ...common, id: "tag", name: "Technical", permissions: [], tagDivision: "Technical" },
    ]);
  });
});
beforeEach(async () => {
  await t.run(async (db) => {
    await db.delete(accessLog);
    await db.delete(roleAssignments);
    await db.update(memberProfiles).set({ accessUpdatedBy: null });
    await db.insert(roleAssignments).values({ ...self, ...seed });
  });
});
afterAll(async () => { await t?.database.drop(); });

it("grants access once across concurrent requests, then revokes it once", async () => {
  const owner = t.withIdentity({ subject: "owner" }), member = t.withIdentity({ subject: "member" });
  expect((await member.query(viewer, {}))?.isAdmin).toBe(false);
  expect(await Promise.all([owner.mutation(assign, review), owner.mutation(assign, review)])).toEqual([null, null]);
  expect((await member.query(viewer, {}))?.isAdmin).toBe(true);
  const [profile] = await t.run((db) => db.select().from(memberProfiles).where(eq(memberProfiles.ownerId, "member")));
  expect(profile.accessUpdatedBy).toBe("owner");
  expect(await t.run((db) => db.select().from(roleAssignments).where(eq(roleAssignments.ownerId, "member"))))
    .toEqual([expect.objectContaining({ ...review, assignedBy: "owner", assignedAt: expect.any(Number) })]);

  await t.run((db) => db.update(memberProfiles).set({ accessUpdatedBy: "other" }).where(eq(memberProfiles.id, profile.id)));
  expect(await owner.mutation(unassign, review)).toBeNull();
  expect((await member.query(viewer, {}))?.isAdmin).toBe(false);
  expect(await owner.mutation(unassign, review)).toBeNull();
  expect(await t.run((db) => db.select({ by: memberProfiles.accessUpdatedBy }).from(memberProfiles).where(eq(memberProfiles.id, profile.id)))).toEqual([{ by: "owner" }]);
  const rows = await t.run((db) => db.select().from(accessLog));
  const entry = { actorId: "owner", targetId: "member", roleId: "review" };
  expect(rows).toHaveLength(2);
  expect(rows).toContainEqual(expect.objectContaining({ ...entry, change: "roleAssigned", from: "", to: "Peninjau" }));
  expect(rows).toContainEqual(expect.objectContaining({ ...entry, change: "roleRemoved", from: "Peninjau", to: "" }));
});

it("only grants manual roles to active, onboarded non-owners", async () => {
  const owner = t.withIdentity({ subject: "owner" });
  for (const [ownerId, message] of [["owner", "Pemilik sudah memegang"], ["inactive", "Aktifkan kembali"], ["new", "Member tidak ditemukan"], ["absent", "Member tidak ditemukan"]]) {
    await expect(owner.mutation(assign, { ...review, ownerId })).rejects.toThrow(message);
  }
  await expect(owner.mutation(assign, { ...review, roleId: "tag" })).rejects.toThrow("otomatis untuk Core Team dan BoD Technical");
  expect(await t.run((db) => db.select().from(accessLog))).toEqual([]);
});

it("requires roles.manage and cannot give or take permissions the manager lacks", async () => {
  const member = t.withIdentity({ subject: "member" }), manager = t.withIdentity({ subject: "manager" });
  for (const fn of [assign, unassign]) await expect(member.mutation(fn, review)).rejects.toThrow("Kelola peran");
  await expect(manager.mutation(assign, review)).rejects.toThrow("tidak kamu pegang");
  expect(await manager.mutation(unassign, review)).toBeNull(); // No grant to take.
  await t.run((db) => db.insert(roleAssignments).values({ ...review, ...seed }));
  await expect(manager.mutation(unassign, review)).rejects.toThrow("tidak kamu pegang");
  expect((await member.query(viewer, {}))?.isAdmin).toBe(true);
  expect(await t.run((db) => db.select().from(accessLog))).toEqual([]);
});

it("removes every duplicate grant from a deactivated member without disturbing another role", async () => {
  const grant = { ...review, ownerId: "inactive" };
  await t.run((db) => db.insert(roleAssignments).values([{ ...grant, ...seed }, { ...grant, ...seed }, { ...grant, ...seed, roleId: "backup" }]));
  await t.withIdentity({ subject: "owner" }).mutation(unassign, grant);
  expect(await t.run((db) => db.select({ roleId: roleAssignments.roleId }).from(roleAssignments).where(eq(roleAssignments.ownerId, "inactive")))).toEqual([{ roleId: "backup" }]);
  expect(await t.run((db) => db.select().from(accessLog))).toEqual([expect.objectContaining({ change: "roleRemoved", targetId: "inactive" })]);
});

it("can remove its own management role only while another role keeps management access", async () => {
  const manager = t.withIdentity({ subject: "manager" });
  await expect(manager.mutation(unassign, self)).rejects.toThrow("dari dirimu sendiri");
  expect(await t.run((db) => db.select().from(accessLog))).toEqual([]);
  const backup = { ...self, roleId: "backup" };
  await manager.mutation(assign, backup); // The rejected removal kept the original grant.
  expect(await manager.mutation(unassign, self)).toBeNull();
  await expect(manager.mutation(unassign, backup)).rejects.toThrow("dari dirimu sendiri");
  expect(await t.run((db) => db.select({ roleId: roleAssignments.roleId }).from(roleAssignments).where(eq(roleAssignments.ownerId, "manager")))).toEqual([{ roleId: "backup" }]);
});
