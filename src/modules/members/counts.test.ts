import { afterAll, beforeEach, expect, it, spyOn } from "bun:test";
import { eq, gt } from "drizzle-orm";
import { divisions } from "../../../packages/shared/src/lib/onboarding";
import { type ApiTest, apiTest } from "../../../test/api";
import { testConfig } from "../../../test/config";
import type { Tx } from "../../db/client";
import { authUser } from "../../db/schema/auth";
import { memberProfiles, memberStats } from "../../db/schema/members";
import { jobHandlers } from "../../jobs/handlers";
import { ownerIds } from "../access/permissions";
import { audienceCounts, countedStats, deleteProfile, insertProfile, type MemberStats, patchProfile, rebuild } from "./counts";

// convex/memberCounts.test.ts, the cases this module owns. Those through `dashboard.stats`, `setActive`,
// `setMemberType`, `deleteAccount` and the members list move with the dashboard (#8); onboarding's with `saveStep`.

const env = { APPRECIATION_ADMIN_EMAILS: "owner@example.com" };
const config = testConfig(env);
let t: ApiTest;
const tests: ApiTest[] = [];
beforeEach(async () => {
  t = await apiTest(env);
  tests.push(t);
});
afterAll(() => Promise.all(tests.map((each) => each.database.drop())));

/** A signed-in account; `onboarded` gives it a completed profile written straight to the table, as before #471. */
async function account(email: string, { onboarded = true } = {}) {
  const id = email.split("@")[0]!, at = new Date();
  await t.run(async (tx) => {
    await tx.insert(authUser).values({ id, email, name: id, emailVerified: true, createdAt: at, updatedAt: at });
    if (onboarded) {
      await tx.insert(memberProfiles).values({
        ownerId: id, fullName: id, campus: "IPB University", studyProgram: "Ilmu Komputer", nextStep: 6, revision: 6,
        updatedAt: Date.now(), memberType: "member", completedAt: Date.now(),
      });
    }
  });
  return id;
}

/** Every onboarded profile counted afresh, as `dashboard.scanStats` does: what the stored counts must agree with. */
async function scanned(tx: Tx, owners: ReadonlySet<string>): Promise<MemberStats> {
  const profiles = await tx.select().from(memberProfiles).where(gt(memberProfiles.completedAt, 0));
  const count = (test: (profile: (typeof profiles)[number]) => boolean) => profiles.filter(test).length;
  return {
    members: profiles.length,
    core: count((profile) => profile.memberType === "core"),
    bod: count((profile) => profile.memberType === "bod"),
    deactivated: count((profile) => !owners.has(profile.ownerId) && Boolean(profile.deactivatedAt)),
    owners: count((profile) => owners.has(profile.ownerId)),
    unconfirmed: count((profile) => (profile.memberType === "core" || profile.memberType === "bod") && !profile.tagConfirmedAt),
    league: count((profile) => profile.joinedVia === "league"),
    divisions: Object.fromEntries(divisions.map((division) => [division, count((profile) => profile.division === division)])),
  };
}
const both = () => t.run(async (tx) => {
  const owners = await ownerIds({ db: tx, config, identity: null });
  return { counted: await countedStats(tx, owners), scanned: await scanned(tx, owners) };
});
async function expectAgree() {
  const { counted, scanned } = await both();
  expect(counted).toEqual(scanned);
  return scanned;
}
const profileId = async (ownerId: string) => (await t.run((tx) => tx.select({ id: memberProfiles.id }).from(memberProfiles).where(eq(memberProfiles.ownerId, ownerId))))[0]!.id;
const statsRows = () => t.run((tx) => tx.select().from(memberStats));

it("counts existing profiles once rebuilt, from the worker's cron, and a second rebuild changes nothing", async () => {
  await account("owner@example.com");
  await account("a@example.com");
  await account("b@example.com");
  await account("fresh@example.com", { onboarded: false });
  expect((await both()).counted).toBeNull();

  const cron = jobHandlers["memberCounts.rebuild"]!;
  expect(await cron({ db: t.database.db, config, signal: new AbortController().signal }, {})).toEqual({ members: 3, drift: [] });
  expect(await expectAgree()).toMatchObject({ members: 3, owners: 1 });
  expect(await t.mutation(rebuild, {})).toEqual({ members: 3, drift: [] });
  expect(await statsRows()).toHaveLength(1);
});

it("follows every counted fact through the write helpers", async () => {
  const owner = await account("owner@example.com");
  await t.mutation(rebuild, {});
  const base = { fullName: "Dibuat Langsung", campus: "IPB University", studyProgram: "Ilmu Komputer", nextStep: 6 as const, revision: 1, updatedAt: 0 };

  const { id } = await t.run((tx) => insertProfile(tx, { ...base, ownerId: "direct", memberType: "core", division: "Technical" }));
  expect((await expectAgree()).members).toBe(1); // not onboarded yet: no count
  await t.run((tx) => patchProfile(tx, id, { completedAt: 1, joinedVia: "league" }));
  expect(await expectAgree()).toMatchObject({ members: 2, core: 1, unconfirmed: 1, league: 1 });
  await t.run((tx) => patchProfile(tx, id, { tagConfirmedAt: 2, division: "Media & Creative" }));
  expect(await expectAgree()).toMatchObject({ unconfirmed: 0 });
  await t.run((tx) => patchProfile(tx, id, { deactivatedAt: 3 }));
  expect(await expectAgree()).toMatchObject({ deactivated: 1 });
  await t.run((tx) => patchProfile(tx, id, { division: null, memberType: "member", deactivatedAt: null }));
  expect(await expectAgree()).toMatchObject({ core: 0, deactivated: 0 });

  // An owner's deactivation never counts: the allowlist makes them owner and active.
  const ownerProfile = await profileId(owner);
  await t.run((tx) => patchProfile(tx, ownerProfile, { deactivatedAt: 4 }));
  expect(await expectAgree()).toMatchObject({ owners: 1, deactivated: 0 });

  // A name or photo edit touches no count, so it leaves the row alone.
  const before = await statsRows();
  await t.run((tx) => patchProfile(tx, id, { fullName: "Ganti Nama", revision: 2 }));
  expect(await statsRows()).toEqual(before);

  await t.run((tx) => deleteProfile(tx, id));
  expect(await expectAgree()).toMatchObject({ members: 1, league: 0 });
});

it("corrects counts a write around the helpers left wrong, and says which", async () => {
  await account("owner@example.com");
  const member = await account("member@example.com");
  await t.mutation(rebuild, {});
  await t.run((tx) => tx.update(memberProfiles).set({ joinedVia: "league" }).where(eq(memberProfiles.ownerId, member)));
  expect((await both()).counted).toMatchObject({ league: 0 });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  expect(await t.mutation(rebuild, {})).toEqual({ members: 2, drift: ["league"] });
  expect(warn).toHaveBeenCalledWith("memberCounts.rebuild corrected league");
  warn.mockRestore();
  await expectAgree();
});

it("counts each community tag's active members for gathering audiences, from the first rebuild that adds them (#685)", async () => {
  await account("owner@example.com");
  const member = await account("member@example.com");
  await account("other@example.com");
  await t.mutation(rebuild, {});
  expect(await t.run(audienceCounts)).toEqual({ member: 3, core: 0, bod: 0 });

  // A row stored before these counts: writes leave them out until the rebuild adds them whole.
  await t.run(async (tx) => {
    const [row] = await tx.select().from(memberStats);
    await tx.update(memberStats).set({ counts: row!.counts.filter(({ key }) => !key.startsWith("audience:")) });
  });
  expect(await t.run(audienceCounts)).toBeNull();
  const id = await profileId(member);
  await t.run((tx) => patchProfile(tx, id, { deactivatedAt: 1 }));
  expect(await t.run(audienceCounts)).toBeNull();
  expect((await expectAgree()).deactivated).toBe(1);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  expect((await t.mutation(rebuild, {})).drift).toEqual(["audience:member"]);
  warn.mockRestore();
  expect(await t.run(audienceCounts)).toEqual({ member: 2, core: 0, bod: 0 });

  await t.run((tx) => patchProfile(tx, id, { deactivatedAt: null, memberType: "core", division: "Technical" }));
  expect(await t.run(audienceCounts)).toEqual({ member: 2, core: 1, bod: 0 });
  expect(await t.mutation(rebuild, {})).toEqual({ members: 3, drift: [] });
});
