import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { type Account, account, giveRole, systemRoleId, takeRole } from "../../../test/accounts";
import { type ApiTest, apiTest } from "../../../test/api";
import { memberProfiles, viewAs } from "../../db/schema/members";
import { gatherings } from "../../db/schema/programs";
import { seedRoles } from "../access/seed";
import { rebuild } from "../members/counts";
import { updateProfile } from "../members/members";
import { exportMembers, members, stats, viewer } from "./members";

// convex/dashboard.test.ts, the cases of the viewer, the members list, the export and the stats. Tags and deactivation
// are written to the profile where Convex's tests called setActive and setMemberType, which come in a later PR.

const page = { numItems: 20, cursor: null };
const everyone = { search: "", filters: {}, page: 1, pageSize: 20 };
let t: ApiTest;
const tests: ApiTest[] = [];
beforeEach(async () => {
  t = await apiTest({ APPRECIATION_ADMIN_EMAILS: "owner@example.com" });
  tests.push(t);
  await t.mutation(seedRoles, {});
});
afterAll(() => Promise.all(tests.map((each) => each.database.drop())));

const patch = (who: Account, fields: Partial<typeof memberProfiles.$inferInsert>) =>
  t.run((tx) => tx.update(memberProfiles).set(fields).where(eq(memberProfiles.ownerId, who.id)));

describe("the dashboard's viewer", () => {
  it("derives roles from the allowlist and profile, and requires completed onboarding", async () => {
    expect(await t.query(viewer, {})).toBeNull();
    const owner = await account(t, "owner@example.com");
    const fresh = await account(t, "fresh@example.com", { onboarded: false });
    expect(await owner.query(viewer, {})).toMatchObject({ role: "owner", active: true, onboarded: true, roles: [], doorHelper: false });
    expect(await fresh.query(viewer, {})).toMatchObject({ role: "member", onboarded: false, permissions: [] });
  });

  it("shows a door helper, and the role a view as a role holds", async () => {
    const owner = await account(t, "owner@example.com");
    const helper = await account(t, "pintu@example.com");
    await t.run((tx) => tx.insert(gatherings).values({
      title: "Kumpul", startsAt: Date.now(), endsAt: Date.now() + 3_600_000, venue: "Javano", audience: ["member"], status: "draft",
      helpers: [helper.id], createdBy: owner.id, createdAt: 1, updatedAt: 1,
    }));
    expect(await helper.query(viewer, {})).toMatchObject({ doorHelper: true });
    const adminRole = await systemRoleId(t, "admin");
    const started = Date.now();
    await t.run((tx) => tx.insert(viewAs).values({ sessionId: `s-${owner.id}`, actorId: owner.id, mode: "role", roleId: adminRole, detail: `role:${adminRole}`, reason: "Tiket uji", startedAt: started, expiresAt: started + 900_000 }));
    expect(await owner.query(viewer, {})).toMatchObject({ role: "member", roles: ["Admin"], permissions: expect.arrayContaining(["members.view"]) });
    expect((await owner.query(viewer, {}))!.permissions).not.toContain("roles.manage");
  });
});

describe("the members list", () => {
  it("opens to the Admin role, which does not give roles, and filters by role (gdgoc-web#702)", async () => {
    const owner = await account(t, "owner@example.com");
    const member = await account(t, "member@example.com");
    const other = await account(t, "other@example.com");
    await expect(member.query(members, everyone)).rejects.toThrow("hanya untuk pemegang izin");
    await giveRole(t, owner, member.id, "admin");
    expect(await member.query(viewer, {})).toMatchObject({ roles: ["Admin"], permissions: expect.arrayContaining(["members.view"]) });
    await expect(giveRole(t, member, other.id, "admin")).rejects.toThrow("“Kelola peran”");
    const adminRole = await systemRoleId(t, "admin");
    const emails = async (roles: string[]) => (await member.query(members, { ...everyone, filters: { roles } })).rows.map((row) => row.email).sort();
    expect(await emails([adminRole])).toEqual(["member@example.com"]);
    expect(await emails(["owner"])).toEqual(["owner@example.com"]);
    expect(await emails(["none"])).toEqual(["other@example.com"]);
    expect(await emails(["owner", adminRole])).toEqual(["member@example.com", "owner@example.com"]);
    // A page loaded before #702 still sends the old facets, which are ignored.
    const old = { ...everyone, filters: { access: ["admin"], reviewer: false, league: false } };
    expect((await member.query(members, old)).rows).toHaveLength(3);
    await takeRole(t, owner, member.id, "admin");
    await expect(member.query(members, everyone)).rejects.toThrow("hanya untuk pemegang izin");
  });

  it("lists only onboarded members with emails and roles, and counts them", async () => {
    const owner = await account(t, "owner@example.com", { name: "Pemilik" });
    await account(t, "member@example.com", { name: "Anggota Satu" });
    await account(t, "fresh@example.com", { onboarded: false });
    const rows = (await owner.query(members, everyone)).rows;
    expect(rows.map((row) => [row.email, row.role]).sort()).toEqual([["member@example.com", "member"], ["owner@example.com", "owner"]]);
    const counts = await owner.query(stats, {});
    expect(counts).toMatchObject({ members: 2, owners: 1, withRoles: 0, core: 0, bod: 0, deactivated: 0, unconfirmed: 0 });
    // Roles given by hand only: tag roles follow from the community tag.
    expect(counts.roles.map((role) => [role.name, role.members])).toEqual([
      ["Admin", 0], ["Moderator Discord", 0], ["Pengelola Tech Support", 0], ["Peninjau Apresiasi", 0], ["Peninjau Dokumen Tech League", 0],
    ]);
  });

  it("finds members by name", async () => {
    const owner = await account(t, "owner@example.com");
    await account(t, "a@example.com", { name: "Rania Putri" });
    await account(t, "b@example.com", { name: "Bima Sakti" });
    expect((await owner.query(members, { ...everyone, search: "rania" })).rows.map((row) => row.fullName)).toEqual(["Rania Putri"]);
    expect(await owner.query(members, { ...everyone, search: "&|!" })).toMatchObject({ rows: [], total: 0, page: 1 });
  });

  it("filters by role, community, division, tag confirmation and status, and counts each option the same before and after the first rebuild", async () => {
    const owner = await account(t, "owner@example.com", { name: "Pemilik" });
    const admin = await account(t, "admin@example.com", { name: "Admin" });
    const tech = await account(t, "tech@example.com", { name: "Tekno" });
    const media = await account(t, "media@example.com", { name: "Media" });
    const gone = await account(t, "gone@example.com", { name: "Pergi" });
    await giveRole(t, owner, admin.id, "admin");
    await patch(media, { memberType: "core", division: "Media & Creative", tagConfirmedAt: 1 });
    await patch(gone, { deactivatedAt: 1 });
    // A self-declared tag: Core Team Technical, not yet confirmed by staff.
    await patch(tech, { memberType: "core", division: "Technical" });
    const names = async (filters: object) => (await owner.query(members, { ...everyone, filters, sort: "name-asc" })).rows.map((row) => row.fullName);
    const adminRole = await systemRoleId(t, "admin");
    expect(await names({ roles: ["owner"] })).toEqual(["Pemilik"]);
    expect(await names({ roles: ["owner", adminRole] })).toEqual(["Admin", "Pemilik"]);
    expect(await names({ roles: ["none"] })).toEqual(["Media", "Pergi", "Tekno"]);
    expect(await names({ community: ["core"] })).toEqual(["Media", "Tekno"]);
    expect(await names({ community: ["member"] })).toEqual(["Admin", "Pemilik", "Pergi"]);
    expect(await names({ community: ["core"], divisions: ["Technical"] })).toEqual(["Tekno"]);
    expect(await names({ tag: "unconfirmed" })).toEqual(["Tekno"]);
    expect(await names({ tag: "confirmed" })).toEqual(["Media"]);
    expect(await names({ status: "deactivated" })).toEqual(["Pergi"]);
    expect(await names({ status: "active", roles: ["none"] })).toEqual(["Media", "Tekno"]);
    const expected = {
      members: 5, owners: 1, withRoles: 1, core: 2, bod: 0, deactivated: 1, unconfirmed: 1,
      divisions: expect.objectContaining({ Technical: 1, "Media & Creative": 1, "Program & Development": 0 }),
    };
    expect(await owner.query(stats, {})).toMatchObject(expected);
    await t.mutation(rebuild, {});
    expect(await owner.query(stats, {})).toMatchObject(expected);
  });

  it("pages members by number, with a total, sorted by join date or name", async () => {
    const owner = await account(t, "owner@example.com", { name: "Pemilik" });
    for (const name of ["Dewi", "Bima", "Citra", "Adi"]) await account(t, `${name.toLowerCase()}@example.com`, { name });
    const first = await owner.query(members, { ...everyone, sort: "name-asc", pageSize: 2 });
    expect(first).toMatchObject({ total: 5, page: 1, pageSize: 2, pageCount: 3 });
    expect(first.rows.map((row) => row.fullName)).toEqual(["Adi", "Bima"]);
    expect((await owner.query(members, { ...everyone, sort: "name-asc", page: 3, pageSize: 2 })).rows.map((row) => row.fullName)).toEqual(["Pemilik"]);
    // A page past the end (e.g. after a deactivation emptied it) comes back as the last page.
    expect(await owner.query(members, { ...everyone, sort: "name-asc", page: 9, pageSize: 2 })).toMatchObject({ page: 3 });
    expect((await owner.query(members, { ...everyone, pageSize: 2 })).rows.map((row) => row.fullName)).toEqual(["Adi", "Citra"]);
    expect((await owner.query(members, { ...everyone, sort: "joined-asc", pageSize: 2 })).rows.map((row) => row.fullName)).toEqual(["Pemilik", "Dewi"]);
    expect((await owner.query(members, { ...everyone, sort: "name-desc", pageSize: 2 })).rows.map((row) => row.fullName)).toEqual(["Pemilik", "Dewi"]);
  });

  it("sorts names as the site's collator does: no case or accent, numbers by value, then newest first", async () => {
    const owner = await account(t, "owner@example.com", { name: "Zaki" });
    for (const [email, name] of [["a10", "Adi 10"], ["a9", "adi 9"], ["a2", " Ádi 2"], ["r1", "rania"], ["r2", "Rania"]]) await account(t, `${email}@example.com`, { name });
    const names = (await owner.query(members, { ...everyone, sort: "name-asc" })).rows.map((row) => row.fullName);
    expect(names).toEqual([" Ádi 2", "adi 9", "Adi 10", "Rania", "rania", "Zaki"]);
  });

  it("shows when a member last changed their Instagram username, in the list and the CSV (#235)", async () => {
    const owner = await account(t, "owner@example.com", { name: "Pemilik" });
    const admin = await account(t, "admin@example.com", { name: "Admin" });
    const member = await account(t, "member@example.com", { name: "Anggota" });
    await giveRole(t, owner, admin.id, "admin");
    const row = async () => (await admin.query(members, everyone)).rows.find((item) => item.ownerId === member.id)!;
    expect(await row()).toMatchObject({ instagramChangedAt: null });
    const values = { fullName: "Anggota", institutionKind: "campus" as const, campus: "IPB University", studyProgram: "Ilmu Komputer", instagram: "anggota.baru" };
    const saved = await member.mutation(updateProfile, { revision: 4, values });
    expect(await row()).toMatchObject({ instagram: "anggota.baru", instagramChangedAt: saved.instagramChangedAt });
    const exported = (await owner.query(exportMembers, { paginationOpts: page })).page;
    expect(exported.find((item) => item.ownerId === member.id)).toMatchObject({ instagramChangedAt: saved.instagramChangedAt });
    expect(exported.find((item) => item.ownerId === admin.id)).toMatchObject({ instagramChangedAt: null });
  });
});

describe("the members export", () => {
  it("is for owners only, with every onboarded member and their review access, page by page", async () => {
    const owner = await account(t, "owner@example.com", { name: "Pemilik" });
    const admin = await account(t, "admin@example.com", { name: "Admin" });
    const member = await account(t, "member@example.com", { name: "Anggota" });
    await account(t, "fresh@example.com", { onboarded: false });
    await giveRole(t, owner, admin.id, "admin");
    await expect(admin.query(exportMembers, { paginationOpts: page })).rejects.toThrow("“Unduh data pribadi”");
    await expect(member.query(exportMembers, { paginationOpts: page })).rejects.toThrow("“Unduh data pribadi”");
    const first = await owner.query(exportMembers, { paginationOpts: { numItems: 2, cursor: null } });
    const rest = await owner.query(exportMembers, { paginationOpts: { numItems: 2, cursor: first.continueCursor } });
    expect(rest.isDone).toBe(true);
    const rows = [...first.page, ...rest.page].map((row) => [row.email, row.role, row.roles, row.permissions.includes("appreciations.review")]).sort();
    expect(rows).toEqual([["admin@example.com", "member", ["Admin"], true], ["member@example.com", "member", [], false], ["owner@example.com", "owner", [], true]]);
  });
});

describe("roles in the list (gdgoc-web#702)", () => {
  it("shows a reviewer's role, filters by it and counts its holders, owners left out", async () => {
    const owner = await account(t, "owner@example.com");
    const admin = await account(t, "admin@example.com");
    const member = await account(t, "member@example.com");
    await giveRole(t, owner, admin.id, "admin");
    await giveRole(t, owner, member.id, "appreciationReviewer");
    expect(await member.query(viewer, {})).toMatchObject({ roles: ["Peninjau Apresiasi"], permissions: expect.arrayContaining(["appreciations.review"]) });
    const reviewerRole = await systemRoleId(t, "appreciationReviewer");
    expect((await owner.query(members, { ...everyone, filters: { roles: [reviewerRole] } })).rows.map((row) => [row.email, row.roles])).toEqual([["member@example.com", ["Peninjau Apresiasi"]]]);
    const held = (name: string) => expect.objectContaining({ name, members: 1 });
    expect(await owner.query(stats, {})).toMatchObject({ withRoles: 2, roles: expect.arrayContaining([held("Admin"), held("Peninjau Apresiasi")]) });
    // Deactivation suspends every key without taking the role.
    await patch(member, { deactivatedAt: 1 });
    expect(await member.query(viewer, {})).toMatchObject({ active: false, roles: [], permissions: [] });
    expect((await owner.query(members, { ...everyone, filters: { roles: [reviewerRole] } })).rows[0]).toMatchObject({ roles: ["Peninjau Apresiasi"], permissions: [], active: false });
  });
});
