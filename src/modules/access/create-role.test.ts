import { afterAll, beforeAll, beforeEach, expect, it } from "bun:test";
import { eq, ne } from "drizzle-orm";
import { roleLimits } from "../../../packages/shared/src/lib/permissions";
import { type ApiTest, apiTest } from "../../../test/api";
import { authUser } from "../../db/schema/auth";
import { accessLog, memberProfiles, roleAssignments, roles } from "../../db/schema/members";
import { create } from "./roles";

let t: ApiTest;
let manager: Pick<ApiTest, "mutation">;
const plain = { name: "Panitia", description: "", permissions: [], tagDivision: null };

beforeAll(async () => {
  t = await apiTest();
  manager = t.withIdentity({ subject: "manager" });
  await t.run(async (db) => {
    const accounts = ["manager", "member"];
    const at = new Date();
    await db.insert(authUser).values(accounts.map((id) => ({ id, email: `${id}@example.com`, name: id, emailVerified: true, createdAt: at, updatedAt: at })));
    await db.insert(memberProfiles).values(accounts.map((ownerId) => ({ ownerId, fullName: ownerId, campus: "IPB", studyProgram: "Ilmu Komputer", nextStep: 4 as const, revision: 1, updatedAt: 1, completedAt: 1 })));
    // programs.manage without its prerequisite models a stale/imported grant; neither key may be escalated.
    await db.insert(roles).values({ id: "manager", name: "Pengelola", description: "", permissions: ["roles.manage", "league.view", "league.manage", "programs.manage"], updatedAt: 1, updatedBy: "staff" });
    await db.insert(roleAssignments).values({ ownerId: "manager", roleId: "manager", assignedBy: "staff", assignedAt: 1 });
  });
});
beforeEach(async () => {
  await t.run(async (db) => {
    await db.delete(accessLog);
    await db.delete(roles).where(ne(roles.id, "manager"));
  });
});
afterAll(async () => { await t?.database.drop(); });

it("saves the normalized role and records who created it", async () => {
  const id = await manager.mutation(create, { name: " Humas\t Tech  League ", description: " Publikasi lomba. ", permissions: ["league.manage", "retired.key", "league.manage"], tagDivision: "Technical" });
  const [role] = await t.run((db) => db.select().from(roles).where(eq(roles.id, id)));
  expect(role).toMatchObject({ name: "Humas Tech League", description: "Publikasi lomba.", permissions: ["league.view", "league.manage"], tagDivision: "Technical", system: null, updatedBy: "manager", updatedAt: expect.any(Number) });
  expect(await t.run((db) => db.select().from(accessLog))).toEqual([expect.objectContaining({ actorId: "manager", targetId: "", change: "roleCreated", from: "", to: "Humas Tech League", roleId: id, at: expect.any(Number) })]);
});

it.each([
  [{ name: " \t " }, "Isi nama peran"],
  [{ name: "  pEmILik  " }, "“Pemilik” sudah dipakai"],
  [{ name: "n".repeat(roleLimits.name + 1) }, "Nama peran paling panjang"],
  [{ description: "d".repeat(roleLimits.description + 1) }, "Deskripsi peran paling panjang"],
  [{ tagDivision: "Marketing" }, "Pilih divisi"],
] as const)("rejects invalid role fields: %j", async (fields, message) => {
  await expect(manager.mutation(create, { ...plain, ...fields })).rejects.toThrow(message);
});

it("requires roles.manage and checks every grant including implied permissions", async () => {
  await expect(t.withIdentity({ subject: "member" }).mutation(create, plain)).rejects.toThrow("Kelola peran");
  await expect(manager.mutation(create, { ...plain, permissions: ["members.view"] })).rejects.toThrow("izin yang tidak kamu pegang: “Lihat anggota”");
  await expect(manager.mutation(create, { ...plain, permissions: ["programs.manage"] })).rejects.toThrow("izin yang tidak kamu pegang: “Lihat program”");
  expect(await t.run((db) => db.select().from(roles).where(ne(roles.id, "manager")))).toEqual([]);
  expect(await t.run((db) => db.select().from(accessLog))).toEqual([]);
});

it("rejects existing and concurrent names irrespective of spacing or case", async () => {
  await expect(manager.mutation(create, { ...plain, name: " PENGELOLA " })).rejects.toThrow("Sudah ada peran bernama");
  const outcomes = await Promise.allSettled(["Humas   Liga", " HUMAS\tLIGA "].map((name) => manager.mutation(create, { ...plain, name })));
  const [winner] = outcomes.filter((r) => r.status === "fulfilled");
  expect(outcomes.filter((r) => r.status === "rejected")).toEqual([expect.objectContaining({ reason: expect.objectContaining({ status: 409, code: "ROLE_NAME_TAKEN" }) })]);
  expect(await t.run((db) => db.select({ id: roles.id }).from(roles).where(ne(roles.id, "manager")))).toEqual([{ id: winner.value }]);
  expect(await t.run((db) => db.select({ roleId: accessLog.roleId }).from(accessLog))).toEqual([{ roleId: winner.value }]);
});

it("allows the last catalog slot only once even when distinct names race for it", async () => {
  await t.run((db) => db.insert(roles).values(Array.from({ length: roleLimits.roles - 2 }, (_, i) => ({ ...plain, name: `Peran ${i}`, updatedAt: 1, updatedBy: "staff" }))));
  const outcomes = await Promise.allSettled(["Akhir", "Terakhir"].map((name) => manager.mutation(create, { ...plain, name })));
  expect(outcomes.filter((r) => r.status === "rejected")).toEqual([expect.objectContaining({ reason: expect.objectContaining({ status: 409, message: `Paling banyak ${roleLimits.roles} peran. Hapus peran yang tidak dipakai lagi dulu.` }) })]);
  expect(await t.run((db) => db.select({ id: roles.id }).from(roles))).toHaveLength(roleLimits.roles);
});
