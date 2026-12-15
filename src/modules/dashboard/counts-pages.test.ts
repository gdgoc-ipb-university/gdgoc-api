import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { account, giveRole, takeRole } from "../../../test/accounts";
import { type ApiTest, apiTest } from "../../../test/api";
import { testConfig } from "../../../test/config";
import { memberProfiles } from "../../db/schema/members";
import { ownerIds } from "../access/permissions";
import { seedRoles } from "../access/seed";
import { countedStats, rebuild } from "../members/counts";
import { saveStep } from "../members/members";
import { set as setOprec } from "../members/oprec";
import { deleteAccount } from "./delete-account";
import { setActive, setMemberType } from "./manage";
import { members, scanStats, stats } from "./members";

// convex/memberCounts.test.ts: the profile counts through staff mutations, and the dashboard's numbered pages.
const env = { APPRECIATION_ADMIN_EMAILS: "owner@example.com" };
const config = testConfig(env);
let t: ApiTest;
const tests: ApiTest[] = [];
beforeEach(async () => {
  t = await apiTest(env, { queue: true });
  tests.push(t);
  await t.mutation(seedRoles, {});
});
afterAll(() => Promise.all(tests.map((each) => each.database.drop())));

function expectAgree() {
  return t.run(async (tx) => {
    const owners = await ownerIds({ db: tx, config, identity: null });
    const scanned = await scanStats(tx, owners);
    expect(await countedStats(tx, owners)).toEqual(scanned);
    return scanned;
  });
}

it("keeps the counts through onboarding, staff changes and account deletion", async () => {
  const owner = await account(t, "owner@example.com");
  const admin = await account(t, "admin@example.com");
  const member = await account(t, "member@example.com");
  const leaver = await account(t, "leaver@example.com");
  const fresh = await account(t, "fresh@example.com", { onboarded: false });
  // The shared fixture has a draft; start before the first save so saveStep must create the profile itself.
  await t.run((tx) => tx.delete(memberProfiles).where(eq(memberProfiles.ownerId, fresh.id)));
  expect(await owner.query(stats, {})).toMatchObject({ members: 4, owners: 1 });
  expect(await t.mutation(rebuild, {})).toEqual({ members: 4, drift: [] });
  expect(await expectAgree()).toMatchObject({ members: 4, owners: 1 });

  await owner.mutation(setOprec, { open: true, message: "" });
  const values = { fullName: "Teman Pengujian", campus: "IPB University", studyProgram: "Ilmu Komputer", instagram: "teman.uji" };
  for (const step of [1, 2, 3, 4, 5, 6] as const) {
    await fresh.mutation(saveStep, { step, revision: step - 1, values });
    expect((await expectAgree()).members).toBe(step === 6 ? 5 : 4);
  }

  const onboarded = await expectAgree();
  await giveRole(t, owner, admin.id, "admin");
  expect(await expectAgree()).toEqual(onboarded);
  await giveRole(t, owner, member.id, "appreciationReviewer");
  expect(await expectAgree()).toEqual(onboarded);
  expect(await owner.query(stats, {})).toMatchObject({ withRoles: 2, roles: expect.arrayContaining([
    expect.objectContaining({ name: "Admin", members: 1 }), expect.objectContaining({ name: "Peninjau Apresiasi", members: 1 }),
  ]) });
  await admin.mutation(setActive, { ownerId: member.id, active: false });
  expect((await expectAgree()).deactivated).toBe(1);
  await admin.mutation(setActive, { ownerId: member.id, active: true });
  expect(await expectAgree()).toEqual(onboarded);
  await admin.mutation(setMemberType, { ownerId: member.id, memberType: "core", division: "Media & Creative" });
  expect(await expectAgree()).toMatchObject({ core: 1, unconfirmed: 0, divisions: { "Media & Creative": 1 } });
  await admin.mutation(setMemberType, { ownerId: member.id, memberType: "bod", division: "Technical" });
  const tagged = await expectAgree();
  expect(tagged).toMatchObject({ core: 0, bod: 1, divisions: { "Media & Creative": 0, Technical: 1 } });
  await takeRole(t, owner, admin.id, "admin");
  expect(await expectAgree()).toEqual(tagged);
  expect(await owner.query(stats, {})).toMatchObject({ withRoles: 1 });

  await owner.mutation(deleteAccount, { ownerId: leaver.id, confirmName: "leaver" });
  expect(await expectAgree()).toEqual({ ...tagged, members: 4 });
  expect(await t.mutation(rebuild, {})).toEqual({ members: 4, drift: [] });
});

// Give the fixtures explicit join dates independent of the order their accounts were created.
async function joined(name: string, joinedAt: number) {
  const who = await account(t, `${name}@example.com`);
  await t.run((tx) => tx.update(memberProfiles).set({ completedAt: joinedAt }).where(eq(memberProfiles.ownerId, who.id)));
  return who;
}

describe("member list pages", () => {
  it("returns the same pages from either end before and after rebuilding counts", async () => {
    const owner = await joined("owner", 1000);
    for (const i of [4, 2, 6, 1, 5, 3]) await joined(`m${i}`, 1000 + 10 * i);
    await account(t, "fresh@example.com", { onboarded: false });
    const args = { search: "", filters: {}, pageSize: 2 };
    const pages = (sort: "joined-asc" | "joined-desc") => Promise.all([1, 2, 3, 4].map((page) => owner.query(members, { ...args, page, sort })));
    const before = await pages("joined-desc");
    expect(await t.mutation(rebuild, {})).toEqual({ members: 7, drift: [] });
    const names = ["owner", "m1", "m2", "m3", "m4", "m5", "m6"];
    for (const sort of ["joined-desc", "joined-asc"] as const) {
      const result = await pages(sort);
      const ordered = sort === "joined-asc" ? names : [...names].reverse();
      for (const [i, page] of result.entries()) {
        expect(page).toMatchObject({ total: 7, page: i + 1, pageCount: 4, pageSize: 2 });
        expect(page.rows.map((row) => row.fullName)).toEqual(ordered.slice(2 * i, 2 * i + 2));
      }
      if (sort === "joined-desc") expect(result).toEqual(before);
    }
    expect(await owner.query(members, { ...args, page: 9 })).toEqual(before[3]!);
    expect(await owner.query(members, { ...args, page: 1 })).toEqual(before[0]!);
    expect(await owner.query(members, { ...args, page: 0 })).toEqual(before[0]!);
  });

  it("filters, sorts by name and searches across every member before cutting a page", async () => {
    const owner = await joined("owner", 1000);
    const zaki = await joined("zaki", 1010);
    await joined("budi", 1020);
    await t.mutation(rebuild, {});
    await owner.mutation(setActive, { ownerId: zaki.id, active: false });
    const args = { search: "", filters: {}, page: 1, pageSize: 1 };
    const filtered = await owner.query(members, { ...args, filters: { status: "deactivated" } });
    expect(filtered).toMatchObject({ total: 1, rows: [{ fullName: "zaki", active: false }] });
    const sorted = await owner.query(members, { ...args, pageSize: 10, sort: "name-asc" });
    expect(sorted.rows.map((row) => row.fullName)).toEqual(["budi", "owner", "zaki"]);
    for (const search of ["budi", "owner"]) {
      expect(await owner.query(members, { ...args, search })).toMatchObject({ total: 1, rows: [{ fullName: search }] });
    }
  });
});
