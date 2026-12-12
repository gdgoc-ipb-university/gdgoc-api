import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { account, giveRole, takeRole } from "../../../test/accounts";
import { type ApiTest, apiTest } from "../../../test/api";
import { gameBests, gamePlayers } from "../../db/schema/bogor-run";
import { accessLog as log, memberProfiles, roles } from "../../db/schema/members";
import { flagBoardState } from "../../db/schema/programs";
import { viewer as authViewer } from "../../auth/functions";
import { seedRoles } from "../access/seed";
import { updateProfile } from "../members/members";
import { accessLog } from "./access-log";
import { correctProfile, setActive, setMemberType } from "./manage";
import { member as memberPage } from "./member";
import { members, stats, viewer } from "./members";

// convex/dashboard.test.ts's cases of setActive, setMemberType and correctProfile. Review access is read from the viewer's
// keys where Convex also opened appreciations.queue and assignments.list, which #9 ports.

const page = { numItems: 20, cursor: null };
const everyone = { search: "", filters: {}, page: 1, pageSize: 20 };
let t: ApiTest;
const tests: ApiTest[] = [];
beforeEach(async () => {
  t = await apiTest({ APPRECIATION_ADMIN_EMAILS: "owner@example.com" }, { queue: true });
  tests.push(t);
  await t.mutation(seedRoles, {});
});
afterAll(() => Promise.all(tests.map((each) => each.database.drop())));

const reviews = (permissions: string[]) => permissions.includes("appreciations.review");

describe("deactivating members", () => {
  it("blocks their dashboard access, and protects admins and owners", async () => {
    const owner = await account(t, "owner@example.com");
    const admin = await account(t, "admin@example.com");
    const member = await account(t, "member@example.com");
    await giveRole(t, owner, admin.id, "admin");
    await expect(member.mutation(setActive, { ownerId: admin.id, active: false })).rejects.toThrow("hanya untuk pemegang izin");
    await expect(admin.mutation(setActive, { ownerId: owner.id, active: false })).rejects.toThrow("pemilik tidak bisa");
    await expect(admin.mutation(setActive, { ownerId: admin.id, active: false })).rejects.toThrow("akunmu sendiri");
    // Admins change other people's access, so only owners manage their accounts (ADR 0023).
    const peer = await account(t, "peer@example.com");
    await giveRole(t, owner, peer.id, "admin");
    await expect(admin.mutation(setActive, { ownerId: peer.id, active: false })).rejects.toThrow("Hanya pemilik yang bisa mengelola akun yang mengatur akses");
    // An owner deactivates an admin without removing the role first; it holds nothing until reactivated.
    await owner.mutation(setActive, { ownerId: peer.id, active: false });
    await expect(peer.query(members, everyone)).rejects.toThrow("dinonaktifkan");
    await expect(admin.mutation(setActive, { ownerId: peer.id, active: true })).rejects.toThrow("Hanya pemilik yang bisa mengelola akun yang mengatur akses");
    await owner.mutation(setActive, { ownerId: peer.id, active: true });
    expect((await peer.query(members, everyone)).total).toBeGreaterThan(0);

    await admin.mutation(setActive, { ownerId: member.id, active: false });
    expect(await member.query(viewer, {})).toMatchObject({ active: false });
    await expect(giveRole(t, owner, member.id, "admin")).rejects.toThrow("Aktifkan kembali");
    expect((await owner.query(members, { ...everyone, filters: { status: "deactivated" } })).rows.map((row) => row.email)).toEqual(["member@example.com"]);
    await admin.mutation(setActive, { ownerId: member.id, active: true });
    expect(await member.query(viewer, {})).toMatchObject({ active: true });
    await expect(admin.mutation(setActive, { ownerId: "missing", active: false })).rejects.toThrow("Member tidak ditemukan.");
  });

  it("suspends Admin and Peninjau Apresiasi review without taking the role", async () => {
    const owner = await account(t, "owner@example.com");
    const admin = await account(t, "admin@example.com");
    const member = await account(t, "member@example.com");
    await giveRole(t, owner, admin.id, "admin");
    expect(await admin.query(authViewer, {})).toMatchObject({ isAdmin: true });
    await expect(giveRole(t, admin, member.id, "appreciationReviewer")).rejects.toThrow("“Kelola peran”");
    await giveRole(t, owner, member.id, "appreciationReviewer");
    expect(await member.query(authViewer, {})).toMatchObject({ isAdmin: true });

    await owner.mutation(setActive, { ownerId: member.id, active: false });
    expect(reviews((await member.query(viewer, {}))!.permissions)).toBe(false);
    const idle = await account(t, "idle@example.com");
    await owner.mutation(setActive, { ownerId: idle.id, active: false });
    await expect(giveRole(t, owner, idle.id, "appreciationReviewer")).rejects.toThrow("Aktifkan kembali");
    await owner.mutation(setActive, { ownerId: member.id, active: true });
    expect(await member.query(viewer, {})).toMatchObject({ roles: ["Peninjau Apresiasi"], permissions: expect.arrayContaining(["appreciations.review"]) });
    await takeRole(t, owner, member.id, "appreciationReviewer");
    expect(reviews((await member.query(viewer, {}))!.permissions)).toBe(false);
  });

  it("takes the member off the boards and out of their Discord roles, and back, logging only real changes", async () => {
    const owner = await account(t, "owner@example.com", { name: "Pemilik" });
    const runner = await account(t, "runner@example.com");
    const hidden = await account(t, "hidden@example.com");
    const best = (ownerId: string, period: string) => ({ ownerId, period, name: "Pelari", score: 10, achievedAt: 1, hidden: false });
    await t.run(async (tx) => {
      await tx.insert(gameBests).values([best(runner.id, "all"), best(runner.id, "2026-12"), best(hidden.id, "all")]);
      await tx.insert(gamePlayers).values({ ownerId: hidden.id, hiddenAt: 1, hiddenBy: owner.id, hiddenByRole: "owner" });
    });
    const hiddenBests = async (ownerId: string) => (await t.run((tx) => tx.select({ hidden: gameBests.hidden }).from(gameBests).where(eq(gameBests.ownerId, ownerId)))).map((row) => row.hidden);

    await owner.mutation(setActive, { ownerId: runner.id, active: false });
    await owner.mutation(setActive, { ownerId: runner.id, active: false }); // already deactivated: nothing happens
    await owner.mutation(setActive, { ownerId: hidden.id, active: false });
    expect(await hiddenBests(runner.id)).toEqual([true, true]);
    // Changes within the refresh share one Challenge board rebuild.
    expect(await t.sent("flags.rebuildBoard")).toHaveLength(1);
    expect((await t.run((tx) => tx.select().from(flagBoardState)))[0]!.pendingAt).toEqual(expect.any(Number));
    expect((await t.sent("discordRoles.syncOwner")).map((job) => job.ownerId)).toEqual([runner.id, hidden.id]);

    await owner.mutation(setActive, { ownerId: runner.id, active: true });
    await owner.mutation(setActive, { ownerId: hidden.id, active: true });
    expect(await hiddenBests(runner.id)).toEqual([false, false]);
    // Staff hid this player on Bogor Run: reactivation does not bring them back.
    expect(await hiddenBests(hidden.id)).toEqual([true]);
    expect(await t.sent("discordRoles.syncOwner")).toHaveLength(4);
    const changes = (await owner.query(accessLog, { ownerId: runner.id, paginationOpts: page })).page.map(({ from, to }) => `${from}→${to}`);
    expect(changes).toEqual(["deactivated→active", "active→deactivated"]);
    expect(await owner.query(memberPage, { ownerId: runner.id })).toMatchObject({ active: true, accessUpdatedBy: "Pemilik" });
  });
});

describe("community tags", () => {
  it("lets staff assign Core Team with a division, which members cannot do for themselves, and filter the core team", async () => {
    const owner = await account(t, "owner@example.com");
    const admin = await account(t, "admin@example.com");
    const member = await account(t, "member@example.com");
    await giveRole(t, owner, admin.id, "admin");
    for (const ownerId of [owner.id, member.id]) {
      await expect(member.mutation(setMemberType, { ownerId, memberType: "core", division: "Technical" })).rejects.toThrow("hanya untuk pemegang izin");
    }
    await expect(owner.mutation(setMemberType, { ownerId: member.id, memberType: "core", division: "" })).rejects.toThrow("Pilih divisi untuk Core Team");
    await admin.mutation(setMemberType, { ownerId: member.id, memberType: "core", division: "Media & Creative" });
    expect(await member.query(viewer, {})).toMatchObject({ memberType: "core", division: "Media & Creative", tagConfirmed: true });
    await owner.mutation(setMemberType, { ownerId: member.id, memberType: "core", division: "Community & External" });
    expect(await member.query(viewer, {})).toMatchObject({ memberType: "core", division: "Community & External", tagConfirmed: true });
    const core = await owner.query(members, { ...everyone, filters: { community: ["core"] } });
    expect(core.rows.map((row) => [row.email, row.division])).toEqual([["member@example.com", "Community & External"]]);
    expect((await owner.query(stats, {})).core).toBe(1);
    expect(await t.sent("discordRoles.syncOwner")).toHaveLength(2);
  });

  it("lets staff tag BoD with an optional division, and filter and count BoD", async () => {
    const owner = await account(t, "owner@example.com");
    const member = await account(t, "member@example.com");
    await expect(member.mutation(setMemberType, { ownerId: member.id, memberType: "bod", division: "" })).rejects.toThrow("hanya untuk pemegang izin");
    await expect(owner.mutation(setMemberType, { ownerId: member.id, memberType: "bod", division: "Divisi Karangan" })).rejects.toThrow("kosongkan untuk BoD");
    await owner.mutation(setMemberType, { ownerId: member.id, memberType: "bod", division: "" });
    expect(await member.query(viewer, {})).toMatchObject({ memberType: "bod", division: null, role: "member" }); // a tag, not access
    await owner.mutation(setMemberType, { ownerId: member.id, memberType: "bod", division: " Technical " });
    expect(await member.query(viewer, {})).toMatchObject({ memberType: "bod", division: "Technical" });
    const bod = await owner.query(members, { ...everyone, filters: { community: ["bod"] } });
    expect(bod.rows.map((row) => [row.email, row.memberType, row.division])).toEqual([["member@example.com", "bod", "Technical"]]);
    expect((await owner.query(members, { ...everyone, filters: { community: ["core"] } })).rows).toHaveLength(0);
    expect(await owner.query(stats, {})).toMatchObject({ bod: 1, core: 0 });
    await owner.mutation(setMemberType, { ownerId: member.id, memberType: "member", division: "Technical" });
    expect(await member.query(viewer, {})).toMatchObject({ memberType: "member", division: null });
  });

  it("lets Media & Creative Core Team and BoD review Apresiasi once staff confirm their tag", async () => {
    const owner = await account(t, "owner@example.com", { name: "Pemilik" });
    const admin = await account(t, "admin@example.com", { name: "Admin" });
    const media = await account(t, "media@example.com", { name: "Mira Media" });
    const tech = await account(t, "tech@example.com", { name: "Teguh Teknis" });
    const board = await account(t, "board@example.com", { name: "Bima BoD" });
    await giveRole(t, owner, admin.id, "admin");
    // Self-declared during onboarding: no review yet.
    for (const [id, division] of [[media.id, "Media & Creative"], [tech.id, "Technical"]] as const) {
      await t.run((tx) => tx.update(memberProfiles).set({ memberType: "core", division }).where(eq(memberProfiles.ownerId, id)));
    }
    expect(reviews((await media.query(viewer, {}))!.permissions)).toBe(false);

    // Staff confirm the tag unchanged: Media & Creative reviews, Technical does not.
    await admin.mutation(setMemberType, { ownerId: media.id, memberType: "core", division: "Media & Creative" });
    await admin.mutation(setMemberType, { ownerId: tech.id, memberType: "core", division: "Technical" });
    expect(reviews((await media.query(viewer, {}))!.permissions)).toBe(true);
    expect(reviews((await tech.query(viewer, {}))!.permissions)).toBe(false);
    // BoD set by staff is confirmed from the start.
    await admin.mutation(setMemberType, { ownerId: board.id, memberType: "bod", division: "Media & Creative" });
    expect(reviews((await board.query(viewer, {}))!.permissions)).toBe(true);
    const tagged = await admin.query(members, { ...everyone, filters: { community: ["core", "bod"], divisions: ["Media & Creative"], tag: "confirmed" } });
    expect(tagged.rows.map((row) => [row.fullName, row.roles, reviews(row.permissions), row.tagConfirmed]).sort()).toEqual([["Bima BoD", [], true, true], ["Mira Media", [], true, true]]);

    // Deactivation suspends it; reactivation brings it back.
    await admin.mutation(setActive, { ownerId: media.id, active: false });
    expect(reviews((await media.query(viewer, {}))!.permissions)).toBe(false);
    await admin.mutation(setActive, { ownerId: media.id, active: true });
    expect(reviews((await media.query(viewer, {}))!.permissions)).toBe(true);

    const entries = await owner.query(accessLog, { ownerId: media.id, paginationOpts: page });
    expect(entries.page.map(({ change, from, to, actor }) => [change, from, to, actor])).toEqual([
      ["active", "deactivated", "active", "Admin"],
      ["active", "active", "deactivated", "Admin"],
      ["tagConfirmed", "unconfirmed", "core:Media & Creative", "Admin"],
    ]);
  });

  it("refuses a tag whose tag roles carry keys the actor does not hold, given or taken", async () => {
    const owner = await account(t, "owner@example.com");
    const admin = await account(t, "admin@example.com");
    const member = await account(t, "member@example.com");
    await giveRole(t, owner, admin.id, "admin");
    await t.run((tx) => tx.insert(roles).values({ name: "Pengelola Peran Komunitas", description: "", permissions: ["roles.manage"], tagDivision: "Community & External", updatedAt: 1, updatedBy: "" }));
    const refusal = "Kamu tidak bisa memberi atau mencabut izin yang tidak kamu pegang: “Kelola peran”.";
    await expect(admin.mutation(setMemberType, { ownerId: member.id, memberType: "core", division: "Community & External" })).rejects.toThrow(refusal);
    // An unconfirmed tag brings no roles, so a self-declared one can be changed; confirming it gives the roles.
    await t.run((tx) => tx.update(memberProfiles).set({ memberType: "core", division: "Community & External" }).where(eq(memberProfiles.ownerId, member.id)));
    await expect(admin.mutation(setMemberType, { ownerId: member.id, memberType: "core", division: "Community & External" })).rejects.toThrow(refusal);
    await admin.mutation(setMemberType, { ownerId: member.id, memberType: "core", division: "Program & Development" });
    await owner.mutation(setMemberType, { ownerId: member.id, memberType: "core", division: "Community & External" });
    expect(await member.query(viewer, {})).toMatchObject({ roles: ["Pengelola Peran Komunitas"] });
    // Taking it away is refused too.
    await expect(admin.mutation(setMemberType, { ownerId: member.id, memberType: "member", division: "" })).rejects.toThrow(refusal);
  });
});

describe("staff correcting a member's profile (gdgoc-web#235)", () => {
  const values = { fullName: "Rania Putri", institutionKind: "campus" as const, campus: "IPB University", studyProgram: "Ilmu Komputer", instagram: "rania" };
  const logRows = async () => (await t.run((tx) => tx.select().from(log).where(eq(log.change, "profile")).orderBy(log.at, log.creationTime)));
  const profileOf = async (ownerId: string) => (await t.run((tx) => tx.select().from(memberProfiles).where(eq(memberProfiles.ownerId, ownerId))))[0];

  async function people() {
    const owner = await account(t, "owner@example.com", { name: "Pemilik" });
    const admin = await account(t, "admin@example.com", { name: "Admin Satu" });
    const other = await account(t, "other-admin@example.com", { name: "Admin Dua" });
    const member = await account(t, "member@example.com", { name: "Rania" });
    const fresh = await account(t, "fresh@example.com", { onboarded: false });
    for (const id of [admin.id, other.id]) await giveRole(t, owner, id, "admin");
    return { owner, admin, other, member, fresh };
  }

  it("lets an admin correct a member, normalised like onboarding, and logs which fields changed", async () => {
    const { owner, admin, member } = await people();
    await expect(member.mutation(correctProfile, { ownerId: member.id, revision: 4, values })).rejects.toThrow("hanya untuk pemegang izin");
    expect(await admin.query(memberPage, { ownerId: member.id })).toMatchObject({ revision: 4, institutionKind: null });
    expect(await admin.mutation(correctProfile, { ownerId: member.id, revision: 4, values: { ...values, fullName: " Rania   Putri ", instagram: "@Rania" } })).toEqual({ revision: 5 });
    expect(await profileOf(member.id)).toMatchObject({ fullName: "Rania Putri", institutionKind: "campus", instagram: "rania", revision: 5, instagramChangedAt: expect.any(Number) });
    const [row] = await logRows();
    expect(row).toMatchObject({ actorId: admin.id, targetId: member.id, from: "fullName,institutionKind,instagram", to: "fullName,institutionKind,instagram", at: expect.any(Number) });
    // The log keeps which fields, never the values.
    expect(JSON.stringify(row)).not.toMatch(/Rania|rania/);
    const [entry] = (await owner.query(accessLog, { ownerId: member.id, paginationOpts: page })).page;
    expect(entry).toMatchObject({ change: "profile", actor: "Admin Satu", target: "Rania Putri" });
    // The member's own edits are not logged.
    await member.mutation(updateProfile, { revision: 5, values: { ...values, studyProgram: "Statistika" } });
    expect(await logRows()).toHaveLength(1);
  });

  it("follows the member hierarchy: admins correct members, owners also admins, no one an owner or themselves", async () => {
    const { owner, admin, other, member, fresh } = await people();
    await expect(admin.mutation(correctProfile, { ownerId: other.id, revision: 4, values })).rejects.toThrow("Hanya pemilik");
    await expect(admin.mutation(correctProfile, { ownerId: owner.id, revision: 4, values })).rejects.toThrow("Profil pemilik");
    await expect(admin.mutation(correctProfile, { ownerId: admin.id, revision: 4, values })).rejects.toThrow("halaman Profil");
    await expect(owner.mutation(correctProfile, { ownerId: owner.id, revision: 4, values })).rejects.toThrow("halaman Profil");
    await expect(owner.mutation(correctProfile, { ownerId: fresh.id, revision: 4, values })).rejects.toThrow("tidak ditemukan");
    expect(await logRows()).toHaveLength(0);
    await owner.mutation(correctProfile, { ownerId: other.id, revision: 4, values: { ...values, fullName: "Admin Dua Benar" } });
    await owner.mutation(correctProfile, { ownerId: member.id, revision: 4, values });
    expect((await logRows()).map((row) => [row.actorId, row.targetId])).toEqual([[owner.id, other.id], [owner.id, member.id]]);
    // A deactivated member can still be corrected.
    await owner.mutation(setActive, { ownerId: member.id, active: false });
    await admin.mutation(correctProfile, { ownerId: member.id, revision: 5, values: { ...values, campus: "Universitas Pakuan" } });
    expect(await profileOf(member.id)).toMatchObject({ campus: "Universitas Pakuan" });
  });

  it("refuses a stale revision and answers onboarding refuses, and logs nothing for no change", async () => {
    const { admin, member } = await people();
    await member.mutation(updateProfile, { revision: 4, values });
    await expect(admin.mutation(correctProfile, { ownerId: member.id, revision: 4, values: { ...values, fullName: "Tab Lama" } })).rejects.toThrow("perangkat lain");
    await expect(admin.mutation(correctProfile, { ownerId: member.id, revision: 5, values: { ...values, instagram: "a..b" } })).rejects.toThrow("Periksa isian");
    await expect(admin.mutation(correctProfile, { ownerId: member.id, revision: 5, values: { ...values, fullName: "" } })).rejects.toThrow("Periksa isian");
    expect(await admin.mutation(correctProfile, { ownerId: member.id, revision: 5, values })).toEqual({ revision: 5 });
    expect(await logRows()).toHaveLength(0);
    expect(await profileOf(member.id)).toMatchObject({ fullName: "Rania Putri", revision: 5 });
  });
});
