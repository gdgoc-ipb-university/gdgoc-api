// From convex/cohorts.test.ts.
import { afterEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { catalystCohort } from "../../../packages/shared/src/lib/cohort";
import { type ApiTest, apiTest } from "../../../test/api";
import { authUser } from "../../db/schema/auth";
import { accessLog as audit, memberProfiles } from "../../db/schema/members";
import { cohorts, enrolments } from "../../db/schema/programs";
import { giveRole } from "../../../test/accounts";
import { seedRoles } from "../access/seed";
import { accessLog } from "../dashboard/access-log";
import * as programs from "./cohorts";

let current: ApiTest;
afterEach(async () => { await current?.database.drop(); });
async function setup() {
  current = await apiTest({ APPRECIATION_ADMIN_EMAILS: "owner@example.com" });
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

});
