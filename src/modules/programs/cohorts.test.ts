// From convex/cohorts.test.ts.
import { afterEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { catalystCohort } from "../../../packages/shared/src/lib/cohort";
import { type ApiTest, apiTest } from "../../../test/api";
import { authUser } from "../../db/schema/auth";
import { accessLog as audit, memberProfiles, roleAssignments, roles } from "../../db/schema/members";
import { cohortMentors, cohorts, enrolments, teams as cohortTeams } from "../../db/schema/programs";
import { giveRole } from "../../../test/accounts";
import { seedRoles } from "../access/seed";
import { accessLog } from "../dashboard/access-log";
import { deleteAccount } from "../dashboard/delete-account";
import { setActive } from "../dashboard/manage";
import * as programs from "./cohorts";

let current: ApiTest;
afterEach(async () => { await current?.database.drop(); });
async function setup() {
  current = await apiTest({ APPRECIATION_ADMIN_EMAILS: "owner@example.com" }, { queue: true });
  await current.mutation(seedRoles, {});
  return current;
}

async function account(t: ApiTest, email: string, { verified = true, onboarded = true } = {}) {
  const id = crypto.randomUUID(), at = new Date(), name = email.split("@")[0]!;
  await t.run(async (tx) => {
    await tx.insert(authUser).values({ id, email, name, emailVerified: verified, createdAt: at, updatedAt: at });
    if (onboarded) await tx.insert(memberProfiles).values({
      ownerId: id, fullName: `Nama ${name}`, campus: "SMK Negeri 1 Bogor", studyProgram: "RPL",
      nextStep: 4, revision: 4, updatedAt: Date.now(), completedAt: Date.now(), memberType: "member",
    });
  });
  return Object.assign(t.withIdentity({ subject: id, email }), { id });
}

async function enrol(t: ApiTest, cohortId: string, email: string, role: string, extra: { ownerId?: string; status?: "active" | "withdrawn" } = {}) {
  const [row] = await t.run((tx) => tx.insert(enrolments).values({
    cohortId, email, name: email.split("@")[0]!, role, status: "active", importedAt: Date.now(), importedBy: "test", ...extra,
  }).returning({ id: enrolments.id }));
  return row.id;
}

describe("cohorts", () => {
  it("creates and edits cohorts for staff, refusing taken slugs and roles still in use", async () => {
    const t = await setup();
    const owner = await account(t, "owner@example.com");
    const id = await owner.mutation(programs.create, { values: { slug: "", name: "Member Intake 2027", roles: [{ key: "member", name: "Member" }] } });
    expect(await t.run(async (tx) => (await tx.select().from(cohorts).where(eq(cohorts.id, id)))[0])).toMatchObject({ slug: "member-intake-2027", status: "setup" });
    await expect(owner.mutation(programs.create, { values: { slug: "member-intake-2027", name: "Lagi", roles: [{ key: "a", name: "A" }] } })).rejects.toThrow("sudah dipakai");
    await expect(owner.mutation(programs.create, { values: { slug: "x", name: "X", roles: [] } })).rejects.toThrow("Lengkapi isian");

    await enrol(t, id, "a@example.com", "member");
    const renamed = { slug: "member-intake-2027", name: "Member Intake 2027", roles: [{ key: "member", name: "Anggota" }, { key: "lead", name: "Lead" }] };
    await owner.mutation(programs.update, { id, values: renamed, status: "active" });
    expect(await t.run(async (tx) => (await tx.select().from(cohorts).where(eq(cohorts.id, id)))[0])).toMatchObject({ status: "active", roles: renamed.roles });
    await expect(owner.mutation(programs.update, { id, values: { ...renamed, roles: [{ key: "lead", name: "Lead" }] }, status: "active" })).rejects.toThrow("masih dipakai");
    // An unused role can go.
    await owner.mutation(programs.update, { id, values: { ...renamed, roles: [{ key: "member", name: "Anggota" }] }, status: "active" });
  });

  it("seeds Catalyst once", async () => {
    const t = await setup();
    const first = await t.mutation(programs.seedCatalyst, {});
    expect(await t.mutation(programs.seedCatalyst, {})).toBe(first);
  });

  it("claims enrolments for the caller's verified email only, ignoring case, and never moves a claimed row", async () => {
    const t = await setup();
    const cohort = await t.mutation(programs.seedCatalyst, {});
    await enrol(t, cohort, "rania@example.com", "hipster");
    const rania = await account(t, "Rania@Example.com", { verified: false, onboarded: false });
    expect(await rania.mutation(programs.claimMine, {})).toBe(0);
    await t.run((tx) => tx.update(authUser).set({ emailVerified: true }).where(eq(authUser.id, rania.id)));
    expect(await rania.mutation(programs.claimMine, {})).toBe(1);
    expect(await rania.mutation(programs.claimMine, {})).toBe(0);
    const row = await t.run(async (tx) => (await tx.select().from(enrolments))[0]);
    expect(row).toMatchObject({ ownerId: rania.id });
    expect(row?.claimedAt).toBeTypeOf("number");
    // A row already linked to one account stays with it, whoever signs in with its address later.
    const budi = await account(t, "budi@example.com");
    const linked = await enrol(t, cohort, "budi@example.com", "hacker", { ownerId: rania.id });
    expect(await budi.mutation(programs.claimMine, {})).toBe(0);
    expect(await t.run(async (tx) => (await tx.select().from(enrolments).where(eq(enrolments.id, linked)))[0])).toMatchObject({ ownerId: rania.id });
  });

  it("claims concurrent retries just once and counts active claims separately from withdrawals", async () => {
    const t = await setup(), owner = await account(t, "owner@example.com");
    const id = await t.mutation(programs.seedCatalyst, {});
    const dina = await account(t, "dina@example.com", { onboarded: false });
    expect(await dina.query(programs.myInvitation, {})).toBeNull();
    await enrol(t, id, "dina@example.com", "hustler");
    await enrol(t, id, "other@example.com", "hipster");
    await enrol(t, id, "former@example.com", "hipster", { status: "withdrawn" });
    expect(await dina.query(programs.myInvitation, {})).toEqual({ cohort: catalystCohort.name, role: "Hustler" });
    const claims = await Promise.all([dina.mutation(programs.claimMine, {}), dina.mutation(programs.claimMine, {})]);
    expect(claims.sort()).toEqual([0, 1]);
    expect(await owner.query(programs.list, {})).toMatchObject([{ id, active: 2, claimed: 1, withdrawn: 1 }]);
    expect(await owner.query(programs.myInvitation, {})).toBeNull();
    expect(await t.query(programs.myInvitation, {})).toBeNull();
  });
});

const page = { numItems: 20, cursor: null };
const stored = (t: ApiTest, id: string) => t.run(async (tx) => (await tx.select().from(enrolments).where(eq(enrolments.id, id)))[0]);
const emailed = (t: ApiTest, email: string) => t.run(async (tx) => (await tx.select().from(enrolments).where(eq(enrolments.email, email)))[0]);
// Every participant of a cohort on one page of the roster table (#685).
type Caller = { query: ApiTest["query"] };
const everyone = (caller: Caller, cohortId: string) =>
  caller.query(programs.participants, { cohortId, search: "", role: "all", status: "all", team: "all", page: 1, pageSize: 100 }).then((result) => result.rows);
describe("roster and import (#104)", () => {
  async function staffWithCohort() {
    const t = await setup();
    const owner = await account(t, "owner@example.com");
    const cohort = await t.mutation(programs.seedCatalyst, {});
    return { t, owner, cohort };
  }
  const log = (t: ApiTest) => t.run((ctx) => ctx.select().from(audit).orderBy(audit.creationTime, audit.id));

  it("adds new participants, links existing accounts at once, updates known emails, and keeps withdrawn ones withdrawn", async () => {
    const { t, owner, cohort } = await staffWithCohort();
    const member = await account(t, "rania@example.com");
    expect(await owner.mutation(programs.importEnrolments, { cohortId: cohort, rows: [
      { email: " Rania@Example.com", name: "Rania  Putri", role: "hipster" }, { email: "budi@example.com", name: "Budi", role: "hacker" },
    ] })).toEqual({ added: 2, updated: 0, unchanged: 0, linked: 1 });
    const roster = await everyone(owner, cohort);
    expect(roster.map((row) => [row.email, row.name, row.role, row.ownerId === member.id, row.fullName]).sort()).toEqual([
      ["budi@example.com", "Budi", "hacker", false, null], ["rania@example.com", "Rania Putri", "hipster", true, "Nama rania"],
    ]);

    const budi = roster.find((row) => row.email === "budi@example.com")!;
    await owner.mutation(programs.setStatus, { id: budi.id, status: "withdrawn" });
    expect(await owner.mutation(programs.importEnrolments, { cohortId: cohort, rows: [
      { email: "rania@example.com", name: "Rania Putri", role: "hipster" }, { email: "budi@example.com", name: "Budi Santoso", role: "hustler" },
    ] })).toEqual({ added: 0, updated: 1, unchanged: 1, linked: 0 });
    expect(await stored(t, budi.id)).toMatchObject({ name: "Budi Santoso", role: "hustler", status: "withdrawn" });
    expect((await log(t)).map((row) => [row.change, row.from, row.to, row.targetId])).toEqual([
      ["enrolmentStatus", "active", "withdrawn", ""], ["enrolmentRole", "hacker", "hustler", ""],
    ]);
    expect(await owner.query(programs.list, {})).toMatchObject([{ slug: "catalyst-2026", active: 1, claimed: 1, withdrawn: 1 }]);
  });

  it("refuses bad rows, repeated emails, roles outside the cohort, and oversized batches", async () => {
    const { owner, cohort } = await staffWithCohort();
    const row = { email: "a@example.com", name: "A", role: "hacker" };
    await expect(owner.mutation(programs.importEnrolments, { cohortId: cohort, rows: [{ ...row, email: "a@example" }] })).rejects.toThrow("tidak valid");
    await expect(owner.mutation(programs.importEnrolments, { cohortId: cohort, rows: [row, { ...row, email: "A@example.com" }] })).rejects.toThrow("lebih dari sekali");
    await expect(owner.mutation(programs.importEnrolments, { cohortId: cohort, rows: [{ ...row, name: " " }] })).rejects.toThrow("Nama");
    await expect(owner.mutation(programs.importEnrolments, { cohortId: cohort, rows: [{ ...row, role: "mentor" }] })).rejects.toThrow("tidak ada");
    const many = Array.from({ length: 201 }, (_, i) => ({ email: `p${i}@example.com`, name: `P${i}`, role: "hacker" }));
    await expect(owner.mutation(programs.importEnrolments, { cohortId: cohort, rows: many })).rejects.toThrow("Maksimal 200");
  });

  it("changes a role, withdraws and restores, and corrects an email by relinking, each in the access log", async () => {
    const { t, owner, cohort } = await staffWithCohort();
    const wrong = await account(t, "rania.lain@example.com");
    const right = await account(t, "rania@example.com");
    await owner.mutation(programs.importEnrolments, { cohortId: cohort, rows: [{ email: "rania.lain@example.com", name: "Rania", role: "hacker" }, { email: "budi@example.com", name: "Budi", role: "hacker" }] });
    const id = (await emailed(t, "rania.lain@example.com"))!.id;
    expect(await stored(t, id)).toMatchObject({ ownerId: wrong.id });

    await owner.mutation(programs.setRole, { id, role: "hustler" });
    await owner.mutation(programs.setRole, { id, role: "hustler" }); // no change, no log row
    await expect(owner.mutation(programs.setRole, { id, role: "mentor" })).rejects.toThrow("tidak ada");
    await owner.mutation(programs.setStatus, { id, status: "withdrawn" });
    await owner.mutation(programs.setStatus, { id, status: "active" });
    const restored = await stored(t, id);
    expect(restored?.status).toBe("active");
    expect(restored?.withdrawnAt).toBeNull();
    await expect(owner.mutation(programs.setEmail, { id, email: "budi@example.com" })).rejects.toThrow("sudah terdaftar");
    expect(await owner.mutation(programs.setEmail, { id, email: "Rania@Example.com" })).toEqual({ linked: true });
    expect(await stored(t, id)).toMatchObject({ email: "rania@example.com", ownerId: right.id });
    // An address without an account yet unlinks the row until someone signs in with it.
    expect(await owner.mutation(programs.setEmail, { id, email: "baru@example.com" })).toEqual({ linked: false });
    expect((await stored(t, id))?.ownerId).toBeNull();

    const entries = (await owner.query(accessLog, { paginationOpts: page })).page.reverse();
    expect(entries.map((row) => [row.change, row.from, row.to])).toEqual([
      ["enrolmentRole", "hacker", "hustler"], ["enrolmentStatus", "active", "withdrawn"], ["enrolmentStatus", "withdrawn", "active"],
      ["enrolmentEmail", "email", "email"], ["enrolmentEmail", "email", "email"],
    ]);
    expect(entries[0]).toMatchObject({ target: "Nama rania.lain", cohort: { name: "GDGoC Catalyst 2026/27", slug: "catalyst-2026" } });
    expect(entries[4]).toMatchObject({ targetId: right.id, target: "Nama rania" });
  });

  it("names an unclaimed participant in the log by their oprec name", async () => {
    const { t, owner, cohort } = await staffWithCohort();
    await owner.mutation(programs.importEnrolments, { cohortId: cohort, rows: [{ email: "citra@example.com", name: "Citra Dewi", role: "hacker" }] });
    const id = (await t.run((ctx) => ctx.select().from(enrolments).limit(1)))[0].id;
    await owner.mutation(programs.setRole, { id, role: "hipster" });
    expect((await owner.query(accessLog, { paginationOpts: page })).page[0]).toMatchObject({ targetId: "", target: "Citra Dewi" });
  });

  it("tells an accepted applicant their program and role before onboarding, and nobody else", async () => {
    const { t, owner, cohort } = await staffWithCohort();
    await owner.mutation(programs.importEnrolments, { cohortId: cohort, rows: [{ email: "dina@example.com", name: "Dina", role: "hustler" }] });
    const dina = await account(t, "dina@example.com", { onboarded: false });
    const other = await account(t, "lain@example.com", { onboarded: false });
    expect(await dina.query(programs.myInvitation, {})).toEqual({ cohort: "GDGoC Catalyst 2026/27", role: "Hustler" });
    expect(await other.query(programs.myInvitation, {})).toBeNull();
    expect(await t.query(programs.myInvitation, {})).toBeNull();
    const id = (await t.run((ctx) => ctx.select().from(enrolments).limit(1)))[0].id;
    await owner.mutation(programs.setStatus, { id, status: "withdrawn" });
    expect(await dina.query(programs.myInvitation, {})).toBeNull();
  });

  it("exports active participants for Bevy to owners only, with the profile name once signed in", async () => {
    const { t, owner, cohort } = await staffWithCohort();
    const admin = await account(t, "admin@example.com");
    await giveRole(t, owner, admin.id, "admin");
    await account(t, "rania@example.com");
    await owner.mutation(programs.importEnrolments, { cohortId: cohort, rows: [
      { email: "rania@example.com", name: "Rania P", role: "hacker" }, { email: "budi@example.com", name: "Budi", role: "hipster" }, { email: "eka@example.com", name: "Eka", role: "hustler" },
    ] });
    const eka = (await emailed(t, "eka@example.com"))!.id;
    await owner.mutation(programs.setStatus, { id: eka, status: "withdrawn" });
    expect((await owner.query(programs.exportBevy, { cohortId: cohort })).sort((a, b) => a.email.localeCompare(b.email))).toEqual([
      { email: "budi@example.com", name: "Budi" }, { email: "rania@example.com", name: "Nama rania" },
    ]);
    await expect(admin.query(programs.exportBevy, { cohortId: cohort })).rejects.toThrow("“Unduh data pribadi”");
  });

  it("returns null for an unknown cohort", async () => {
    const { owner } = await staffWithCohort();
    expect(await owner.query(programs.roster, { slug: "tidak-ada" })).toBeNull();
  });


  it("serves participants a page at a time by role, status and team, searching names and emails (#685)", async () => {
    const { t, owner, cohort } = await staffWithCohort();
    const rania = await account(t, "rania@example.com");
    await enrol(t, cohort, "rania@example.com", "hipster", { ownerId: rania.id });
    await enrol(t, cohort, "budi@example.com", "hacker");
    await enrol(t, cohort, "citra@example.com", "hacker", { status: "withdrawn" });
    const dina = await enrol(t, cohort, "dina@example.com", "hustler");
    await enrol(t, cohort, "eka@example.com", "hacker");
    const team = await owner.mutation(programs.createTeam, { cohortId: cohort, name: "Tim Kopi" });
    await owner.mutation(programs.setTeam, { id: dina, teamId: team });
    type Args = { search: string; role: string; status: "all" | "claimed" | "unclaimed" | "withdrawn"; team: "all" | "none"; page: number; pageSize: number };
    const page = (args: Partial<Args>) => owner.query(programs.participants, { cohortId: cohort, search: "", role: "all", status: "all", team: "all", page: 1, pageSize: 25, ...args });
    const names = async (args: Partial<Args>) => (await page(args)).rows.map((row) => row.name);

    const all = await page({});
    expect(all.rows.map((row) => row.name)).toEqual(["budi", "citra", "dina", "eka", "rania"]);
    expect(all.counts).toEqual({ all: 5, hacker: 3, hipster: 1, hustler: 1 });
    expect(all.rows[4]).toMatchObject({ fullName: "Nama rania", campus: "SMK Negeri 1 Bogor", teamId: null });
    expect(await names({ role: "hacker" })).toEqual(["budi", "citra", "eka"]);
    expect(await names({ status: "claimed" })).toEqual(["rania"]);
    expect(await names({ status: "unclaimed" })).toEqual(["budi", "dina", "eka"]);
    expect(await names({ status: "withdrawn" })).toEqual(["citra"]);
    // Without a team: active participants only, so neither the withdrawn one nor the one in a team.
    const loose = await page({ team: "none" });
    expect(loose.rows.map((row) => row.name)).toEqual(["budi", "eka", "rania"]);
    expect(loose.counts).toEqual({ all: 3, hacker: 2, hipster: 1, hustler: 0 });
    // The profile name through the search index, an email, and the form's name.
    expect(await names({ search: "Nama" })).toEqual(["rania"]);
    expect(await names({ search: "budi@" })).toEqual(["budi"]);
    expect(await names({ search: "EKA" })).toEqual(["eka"]);
    // Two a page, and a page past the end comes back as the last.
    expect(await page({ page: 2, pageSize: 2 })).toMatchObject({ rows: [{ name: "dina" }, { name: "eka" }], total: 5, page: 2, pageCount: 3 });
    expect(await page({ page: 9, pageSize: 2 })).toMatchObject({ rows: [{ name: "rania" }], page: 3 });

    // The roster gives the counts, and the team section's page (#787) the teams and who has none, by name, without emails.
    const roster = (await owner.query(programs.roster, { slug: "catalyst-2026" }))!;
    expect(roster.counts).toEqual({ participants: 5, active: 4, claimed: 1 });
    expect(roster).not.toHaveProperty("members");
    const teamPage = await owner.query(programs.teamList, { cohortId: cohort, page: 1, pageSize: 25 });
    expect(teamPage).toMatchObject({ rows: [{ id: team, name: "Tim Kopi", members: [{ name: "dina", role: "hustler" }] }], active: 4, assigned: 1, total: 1 });
    expect(teamPage.unassigned.map((row) => [row.name, row.role])).toEqual([["budi", "hacker"], ["eka", "hacker"], ["rania", "hipster"]]);
    expect(JSON.stringify(teamPage)).not.toContain("@");
    // The import reads every participant, withdrawn too, to tell new rows from updates.
    expect((await owner.query(programs.importRoster, { cohortId: cohort })).map((row) => row.email).sort()).toEqual(["budi@example.com", "citra@example.com", "dina@example.com", "eka@example.com", "rania@example.com"]);
  });
});

async function world() {
  const t = await setup();
  const owner = await account(t, "owner@example.com");
  const hacker = await account(t, "hacker@example.com");
  const hustler = await account(t, "hustler@example.com");
  const outsider = await account(t, "member@example.com");
  const hackerMentor = await account(t, "mentor-hacker@example.com");
  const cohort = await t.mutation(programs.seedCatalyst, {});
  await enrol(t, cohort, "hacker@example.com", "hacker");
  await enrol(t, cohort, "hustler@example.com", "hustler");
  await t.run((tx) => tx.insert(cohortMentors).values({ cohortId: cohort, ownerId: hackerMentor.id, role: "hacker", addedBy: "test", addedAt: Date.now() }));
  for (const caller of [hacker, hustler]) await caller.mutation(programs.claimMine, {});
  return { t, owner, hacker, hustler, outsider, hackerMentor, cohort };
}

describe("teams (#107)", () => {
  async function teams() {
    const w = await world();
    const { t, owner, cohort } = w;
    const hipster = await account(t, "hipster@example.com");
    await enrol(t, cohort, "hipster@example.com", "hipster");
    await hipster.mutation(programs.claimMine, {});
    const unclaimed = await enrol(t, cohort, "belum@example.com", "hustler");
    const rows = await t.run((ctx) => ctx.select().from(enrolments));
    const idOf = (email: string) => rows.find((row) => row.email === email)!.id;
    const create = (name: string) => owner.mutation(programs.createTeam, { cohortId: cohort, name });
    return { ...w, hipster, unclaimed, idOf, create };
  }

  it("creates and renames teams with names unique in the cohort, ignoring case", async () => {
    const { owner, create } = await teams();
    const one = await create("  Tim   Satu ");
    await create("Tim Dua");
    await expect(create("tim satu")).rejects.toThrow("sudah dipakai");
    await expect(create(" ")).rejects.toThrow("Isi nama tim");
    await owner.mutation(programs.renameTeam, { id: one, name: "TIM SATU" }); // its own name in other case is fine
    await expect(owner.mutation(programs.renameTeam, { id: one, name: "Tim Dua" })).rejects.toThrow("sudah dipakai");
    // Another cohort may reuse a name.
    const intake = await owner.mutation(programs.create, { values: { slug: "intake", name: "Intake", roles: [{ key: "member", name: "Member" }] } });
    await owner.mutation(programs.createTeam, { cohortId: intake, name: "Tim Dua" });
    expect((await owner.query(programs.roster, { slug: "catalyst-2026" }))!.teams.map((team) => team.name)).toEqual(["Tim Dua", "TIM SATU"]);
  });

  it("keeps each participant in one team, refuses other cohorts and withdrawn participants, and shows the team on the roster", async () => {
    const { t, owner, cohort, idOf, unclaimed, create } = await teams();
    const one = await create("Tim 1");
    const two = await create("Tim 2");
    const set = (email: string, teamId: string | null) => owner.mutation(programs.setTeam, { id: idOf(email), teamId });
    await set("hacker@example.com", one);
    await set("hacker@example.com", two); // moves, never in both
    await owner.mutation(programs.setTeam, { id: unclaimed, teamId: one }); // not signed in yet is fine
    expect(Object.fromEntries((await everyone(owner, cohort)).map((row) => [row.email, row.teamId]))).toMatchObject({ "hacker@example.com": two, "belum@example.com": one, "hipster@example.com": null });
    await set("hacker@example.com", null);
    expect(await stored(t, idOf("hacker@example.com")).then((row) => row.teamId)).toBeNull();

    const intake = await owner.mutation(programs.create, { values: { slug: "intake", name: "Intake", roles: [{ key: "member", name: "Member" }] } });
    const elsewhere = await owner.mutation(programs.createTeam, { cohortId: intake, name: "Tim Lain" });
    await expect(set("hacker@example.com", elsewhere)).rejects.toThrow("bukan tim GDGoC Catalyst");
    await owner.mutation(programs.setStatus, { id: idOf("hipster@example.com"), status: "withdrawn" });
    await expect(set("hipster@example.com", one)).rejects.toThrow("Aktifkan kembali");
  });

  it("pages the teams by name, with members' profile names and who has no team by the form's name, for staff (#787)", async () => {
    const { owner, outsider, cohort, idOf, unclaimed, create } = await teams();
    const made: string[] = [];
    for (let index = 1; index <= 12; index++) made.push(await create(`Tim ${index}`));
    await owner.mutation(programs.setTeam, { id: idOf("hacker@example.com"), teamId: made[11] });
    await owner.mutation(programs.setTeam, { id: idOf("hipster@example.com"), teamId: made[11] });
    await owner.mutation(programs.setTeam, { id: unclaimed, teamId: made[0] });
    const read = (page: number, pageSize = 5) => owner.query(programs.teamList, { cohortId: cohort, page, pageSize });

    const first = await read(1);
    expect(first).toMatchObject({ total: 12, page: 1, pageCount: 3, active: 4, assigned: 3 });
    // By name, numbers in order.
    expect(first.rows.map((row) => row.name)).toEqual(["Tim 1", "Tim 2", "Tim 3", "Tim 4", "Tim 5"]);
    expect(first.rows[0].members).toEqual([{ id: unclaimed, name: "belum", role: "hustler" }]);
    const last = await read(9);
    expect(last).toMatchObject({ page: 3, pageCount: 3 });
    expect(last.rows.map((row) => [row.name, row.members.map((member) => member.name)])).toEqual([["Tim 11", []], ["Tim 12", ["Nama hacker", "Nama hipster"]]]);
    expect(first.unassigned).toEqual([{ id: idOf("hustler@example.com"), name: "hustler", role: "hustler" }]);
    expect((await read(1, 500)).pageSize).toBe(100);
    await expect(outsider.query(programs.teamList, { cohortId: cohort, page: 1, pageSize: 25 })).rejects.toThrow("hanya untuk pemegang izin");
  });

  it("deletes a team by clearing its participants' team", async () => {
    const { t, owner, idOf, create } = await teams();
    const one = await create("Tim 1");
    await owner.mutation(programs.setTeam, { id: idOf("hacker@example.com"), teamId: one });
    await owner.mutation(programs.setTeam, { id: idOf("hustler@example.com"), teamId: one });
    await owner.mutation(programs.deleteTeam, { id: one });
    const left = await t.run(async (ctx) => ({ teams: await ctx.select().from(cohortTeams), members: await ctx.select().from(enrolments).where(eq(enrolments.teamId, one)) }));
    expect(left).toEqual({ teams: [], members: [] });
    await expect(owner.mutation(programs.setTeam, { id: idOf("hacker@example.com"), teamId: one })).rejects.toThrow("Tim tidak ditemukan");
  });

  it("shows a participant their team and active teammates by name and role only", async () => {
    const { owner, hacker, hustler, hipster, outsider, idOf, unclaimed, create } = await teams();
    const one = await create("Tim Kopi");
    for (const id of [idOf("hacker@example.com"), idOf("hustler@example.com"), idOf("hipster@example.com"), unclaimed]) await owner.mutation(programs.setTeam, { id, teamId: one });
    expect(await hacker.query(programs.myTeams, {})).toEqual([{ id: one, name: "Tim Kopi", cohort: "GDGoC Catalyst 2026/27", teammates: [
      { name: "belum", role: "Hustler" }, { name: "Nama hipster", role: "Hipster" }, { name: "Nama hustler", role: "Hustler" },
    ] }]);
    expect(JSON.stringify(await hacker.query(programs.myTeams, {}))).not.toContain("@");
    // A withdrawn teammate drops out; a withdrawn participant sees no team.
    await owner.mutation(programs.setStatus, { id: idOf("hustler@example.com"), status: "withdrawn" });
    expect((await hacker.query(programs.myTeams, {}))[0].teammates.map((row) => row.name)).toEqual(["belum", "Nama hipster"]);
    expect(await hustler.query(programs.myTeams, {})).toEqual([]);
    expect(await outsider.query(programs.myTeams, {})).toEqual([]);
    expect((await hipster.query(programs.myTeams, {}))[0].name).toBe("Tim Kopi");
  });
});

describe("cohort mentors", () => {
  it("deletes an account's enrolments, unclaimed ones for its email, and mentor grants", async () => {
    const { t, owner, hacker, hackerMentor } = await world();
    // The claimed Catalyst enrolment, plus a still-unclaimed one for the same email in another cohort.
    const intake = await owner.mutation(programs.create, { values: { slug: "intake", name: "Intake", roles: [{ key: "member", name: "Member" }] } });
    await enrol(t, intake, "hacker@example.com", "member");
    const counts = await owner.mutation(deleteAccount, { ownerId: hacker.id, confirmName: "Nama hacker" });
    expect(counts).toMatchObject({ enrolments: 2, mentorGrants: 0 });
    expect(await owner.mutation(deleteAccount, { ownerId: hackerMentor.id, confirmName: "Nama mentor-hacker" })).toMatchObject({ enrolments: 0, mentorGrants: 1 });
    const left = await t.run(async (ctx) => ({
      byEmail: await ctx.select().from(enrolments).where(eq(enrolments.email, "hacker@example.com")),
      mentors: await ctx.select().from(cohortMentors),
    }));
    expect(left).toEqual({ byEmail: [], mentors: [] });
  });

  it("lets staff add and remove a role's mentors by account, with the access log, and lists them on the roster", async () => {
    const { t, owner, hacker, outsider, hackerMentor, cohort } = await world();
    const set = (ownerId: string, role: string, on = true) => owner.mutation(programs.setMentor, { cohortId: cohort, ownerId, role, mentor: on });
    await set(outsider.id, "hustler");
    await set(outsider.id, "hustler"); // again: nothing changes
    expect((await owner.query(programs.roster, { slug: "catalyst-2026" }))!.mentors.map((row) => [row.name, row.role]).sort()).toEqual([["Nama member", "hustler"], ["Nama mentor-hacker", "hacker"]]);
    expect((await outsider.query(programs.mentoring, {}))[0].roles.map((role) => role.key)).toEqual(["hustler"]);

    await expect(set(outsider.id, "designer")).rejects.toThrow("tidak ada di");
    await expect(set(hacker.id, "hustler")).rejects.toThrow("tidak bisa menjadi mentornya");
    await expect(set(owner.id, "hacker")).rejects.toThrow("sudah bisa menilai");
    await expect(set("nobody", "hacker")).rejects.toThrow("tidak ditemukan");
    await owner.mutation(setActive, { ownerId: hackerMentor.id, active: false });
    await expect(set(hackerMentor.id, "hipster")).rejects.toThrow("Aktifkan kembali");

    await set(outsider.id, "hustler", false);
    expect((await outsider.query(programs.mentoring, {}))).toEqual([]);
    const log = await t.run((ctx) => ctx.select().from(audit).orderBy(audit.creationTime, audit.id));
    expect(log.filter((row) => row.change === "cohortMentor").map((row) => [row.targetId, row.from, row.to, row.cohortId])).toEqual([[outsider.id, "off", "hustler", cohort], [outsider.id, "hustler", "off", cohort]]);
  });

  it("shows a mentor their roles' active participants by name only", async () => {
    const { t, hacker, outsider, hackerMentor, cohort } = await world();
    await enrol(t, cohort, "belum@example.com", "hacker");
    await enrol(t, cohort, "keluar@example.com", "hacker", { status: "withdrawn" });
    expect(await hackerMentor.query(programs.mentoring, {})).toEqual([
      { id: cohort, name: "GDGoC Catalyst 2026/27", roles: [{ key: "hacker", name: "Hacker", participants: ["belum", "Nama hacker"] }] },
    ]);
    expect(await outsider.query(programs.mentoring, {})).toEqual([]);
    expect(await hacker.query(programs.mentoring, {})).toEqual([]);
  });

  it("offers a cohort role's mentors, leaving out its active participants and the role's mentors", async () => {
    const { t, owner: admin } = await world();
    const manager = await account(t, "manager@example.com");
    const free = await named("putri@example.com", "Rania Putri");
    async function named(email: string, name: string) {
      const user = await account(t, email);
      await t.run((tx) => tx.update(memberProfiles).set({ fullName: name, campus: `Kampus ${name}` }).where(eq(memberProfiles.ownerId, user.id)));
      return user;
    }
    await t.run(async (tx) => {
      await tx.insert(roles).values({ id: "manager", name: "Pengelola", description: "", permissions: ["programs.manage"], updatedAt: 1, updatedBy: "test" });
      await tx.insert(roleAssignments).values({ ownerId: manager.id, roleId: "manager", assignedBy: "test", assignedAt: 1 });
    });
    const names = (rows: { name: string }[]) => rows.map((row) => row.name).sort();
    const cohortId = await t.mutation(programs.seedCatalyst, {});
    const participant = await named("peserta@example.com", "Rania Peserta");
    const withdrawn = await named("keluar@example.com", "Rania Keluar");
    const mentor = await named("mentor@example.com", "Rania Mentor");
    await t.run(async (ctx) => {
      const enrol = { cohortId, name: "Peserta", role: "hacker", importedAt: 1, importedBy: "test" };
      await ctx.insert(enrolments).values({ ...enrol, email: "peserta@example.com", ownerId: participant.id, status: "active" });
      await ctx.insert(enrolments).values({ ...enrol, email: "keluar@example.com", ownerId: withdrawn.id, status: "withdrawn" });
    });
    await admin.mutation(programs.setMentor, { cohortId, ownerId: mentor.id, role: "hacker", mentor: true });

    expect(names(await manager.query(programs.mentorOptions, { cohortId, role: "hacker", search: "Rania" }))).toEqual(["Rania Keluar", "Rania Putri"]);
    expect(names(await manager.query(programs.mentorOptions, { cohortId, role: "hipster", search: "Rania" }))).toEqual(["Rania Keluar", "Rania Mentor", "Rania Putri"]);
    expect(await admin.query(programs.mentorOptions, { cohortId, role: "hacker", search: "Putri" })).toEqual([{ ownerId: free.id, name: "Rania Putri", campus: "Kampus Rania Putri" }]);
    await expect(manager.query(programs.mentorOptions, { cohortId, role: "designer", search: "Rania" })).rejects.toThrow("tidak ada");
  });
});
