// From convex/cohorts.test.ts.
import { afterEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { catalystCohort } from "../../../packages/shared/src/lib/cohort";
import { type ApiTest, apiTest } from "../../../test/api";
import { authUser } from "../../db/schema/auth";
import { memberProfiles } from "../../db/schema/members";
import { cohorts, enrolments } from "../../db/schema/programs";
import * as programs from "./cohorts";

let current: ApiTest;
afterEach(async () => { await current?.database.drop(); });
async function setup() {
  current = await apiTest({ APPRECIATION_ADMIN_EMAILS: "owner@example.com" });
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
