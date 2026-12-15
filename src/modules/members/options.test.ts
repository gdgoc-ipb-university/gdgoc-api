import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Permission } from "../../../packages/shared/src/lib/permissions";
import { type ApiTest, apiTest } from "../../../test/api";
import { testConfig } from "../../../test/config";
import { authUser } from "../../db/schema/auth";
import { memberProfiles, roleAssignments, roles } from "../../db/schema/members";
import { memberOptions } from "./options";

// convex/memberOptions.test.ts goes through its callers in #9 (task reviewers, door helpers, cohort mentors); here the
// same rules are checked on the helper itself, on the names of the Convex fixtures.

const env = { APPRECIATION_ADMIN_EMAILS: "owner@example.com" };
const config = testConfig(env);
let t: ApiTest;
let order = 0;

async function account(id: string, fullName: string, profile: Partial<typeof memberProfiles.$inferInsert> = { completedAt: 1 }) {
  const at = new Date();
  await t.run(async (tx) => {
    await tx.insert(authUser).values({ id, email: `${id}@example.com`, name: fullName, emailVerified: true, createdAt: at, updatedAt: at });
    await tx.insert(memberProfiles).values({
      ownerId: id, fullName, campus: `Kampus ${fullName}`, studyProgram: "Ilmu Komputer", nextStep: 4, revision: 4, updatedAt: 1,
      memberType: "member", creationTime: ++order, ...profile,
    });
  });
  return id;
}

async function role(id: string, permissions: Permission[], { holder, tagDivision }: { holder?: string; tagDivision?: string }) {
  await t.run(async (tx) => {
    await tx.insert(roles).values({ id, name: id, description: "", permissions, tagDivision: tagDivision ?? null, updatedAt: 1, updatedBy: "test" });
    if (holder) await tx.insert(roleAssignments).values({ ownerId: holder, roleId: id, assignedBy: "test", assignedAt: 1 });
  });
}

const staff = { permissions: new Set<Permission>(["members.view"]) };
const manager = { permissions: new Set<Permission>(["assignments.manage"]) };
const options = (viewer: { permissions: ReadonlySet<Permission> }, search: string, holds: Permission = "assignments.review", skip: (profile: { ownerId: string }) => boolean = () => false) =>
  t.run((tx) => memberOptions({ db: tx, identity: null, config }, viewer, search, { holds, skip }));
const names = (found: { name: string }[]) => found.map(({ name }) => name).sort();

beforeAll(async () => {
  t = await apiTest(env);
  // Everyone named Rania: an owner, an admin holding the key by a role, a division lead holding it by tag, a member free
  // to pick, a deactivated one and one still onboarding.
  await account("owner", "Rania Pemilik");
  await role("admin", ["assignments.review", "programs.view"], { holder: await account("admin", "Rania Admin") });
  await role("technical", ["assignments.review"], { tagDivision: "Technical" });
  await account("lead", "Rania Teknis", { completedAt: 1, memberType: "core", division: "Technical", tagConfirmedAt: 1 });
  await account("unconfirmed", "Rania Belum", { completedAt: 1, memberType: "core", division: "Technical" });
  await account("putri", "Rania Putri");
  await account("off", "Rania Nonaktif", { completedAt: 1, deactivatedAt: 2 });
  await account("baru", "Rania Baru", { completedAt: null });
  await account("sari", "Sari Pengelola");
});
afterAll(() => t?.database.drop());

describe("member pickers (gdgoc-web#683)", () => {
  it("offers active, onboarded members who don't hold the key, by assignment or confirmed tag, and never an owner", async () => {
    expect(names(await options(staff, "Rania"))).toEqual(["Rania Belum", "Rania Putri"]);
    // A key the admin's role doesn't carry: the admin is offered too.
    expect(names(await options(staff, "Rania", "gatherings.manage"))).toEqual(["Rania Admin", "Rania Belum", "Rania Putri", "Rania Teknis"]);
  });

  it("shows the campus only to viewers who see it on the members list", async () => {
    expect(await options(staff, "Putri")).toEqual([{ ownerId: "putri", name: "Rania Putri", campus: "Kampus Rania Putri" }]);
    expect(await options(manager, "Putri")).toEqual([{ ownerId: "putri", name: "Rania Putri", campus: null }]);
  });

  it("leaves out whom the picker refuses, already picked or a participant", async () => {
    expect(names(await options(staff, "Rania", "assignments.review", ({ ownerId }) => ownerId === "putri"))).toEqual(["Rania Belum"]);
  });

  it("needs two characters, trims the search, and matches the start of each word in any order", async () => {
    expect(await options(staff, "R")).toEqual([]);
    expect(await options(staff, " r ")).toEqual([]);
    expect(names(await options(staff, " rania "))).toEqual(["Rania Belum", "Rania Putri"]);
    expect(names(await options(staff, "ran pu"))).toEqual(["Rania Putri"]);
    expect(names(await options(staff, "Putri Rania"))).toEqual(["Rania Putri"]);
    expect(await options(staff, "ania")).toEqual([]);
    // Characters to_tsquery reads as operators are not words.
    expect(names(await options(staff, "putri & | ! ( ) :*"))).toEqual(["Rania Putri"]);
    expect(await options(staff, "&| !")).toEqual([]);
  });

  it("offers at most ten, from the 25 best matches", async () => {
    for (let index = 1; index <= 12; index++) await account(`dewi${index}`, `Dewi ${index}`);
    expect(await options(staff, "Dewi")).toHaveLength(10);
    // Equal matches rank newest first: 25 newer, deactivated Wulans fill the window ahead of the one who could be picked.
    await account("wulan", "Wulan Lama");
    for (let index = 1; index <= 25; index++) await account(`wulan${index}`, `Wulan ${index}`, { completedAt: 1, deactivatedAt: 2 });
    expect(await options(staff, "Wulan")).toEqual([]);
    expect(names(await options(staff, "Wulan Lama"))).toEqual(["Wulan Lama"]);
  });
});
