import { describe, expect, it, setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import { registrationBatch } from "../../../packages/shared/src/lib/league-import";
import { leagueSeason, teamsCsv } from "../../../packages/shared/src/lib/league-team";
import type { ApiTest as Test } from "../../../test/api";
import { authUser, leagueDocuments, leagueParticipants, leaguePaymentEvents, leaguePayments, leagueTeamMembers,
  leagueTeams, leagueWithdrawals, memberProfiles, roleAssignments, roles } from "../../db/schema";
import { deleteAccount } from "../dashboard/delete-account";
import { importRegistrations } from "./import";
import { handOver } from "./manage";
import { teams, summary, exportTeams } from "./staff";
import { create, join } from "./teams";
import { account as player, leagueTests, rowsOf, teamOf, world } from "./teams.testing";

const setup = leagueTests();
const hour = 3_600_000;
let created = 0;

async function account(t: Test, email: string, { participant = true, member = false, name = "" } = {}) {
  const user = await player(t, email, { participant, member });
  if (name) await t.run((db) => db.update(memberProfiles).set({ fullName: name }).where(eq(memberProfiles.ownerId, user.id)));
  return user;
}

type TeamOptions = { size?: number; track?: "software" | "uiux" | "business"; captain?: boolean; payBy?: number; imported?: boolean; withdrawn?: boolean; submitted?: boolean };
/** A team of `size` participants named after `tag`, its captain the first; `payBy` gives it "Daftar"'s lock. */
async function team(t: Test, tag: string, { size = 2, track = "software", captain = true, payBy, imported, withdrawn, submitted }: TeamOptions = {}) {
  const people: Awaited<ReturnType<typeof account>>[] = [];
  for (let index = 0; index < size; index++) people.push(await account(t, `${tag}-${index}@example.com`));
  const now = Date.now();
  const teamId = await t.run(async (ctx) => {
    const [{ id }] = await ctx.insert(leagueTeams).values({
      creationTime: now + ++created, season: leagueSeason, name: `Tim ${tag}`, track, code: `C${tag.toUpperCase().padEnd(7, "X")}`, inviteToken: `I${tag.toUpperCase().padEnd(7, "X")}`,
      ...(captain ? { captainId: people[0].id } : {}), createdBy: people[0].id, createdAt: now, updatedAt: now,
      ...(payBy ? { registrationLock: { wave: "early" as const, price: 70000, payBy, lockedAt: now - hour, lockedBy: people[0].id, termsAcceptedAt: now - hour, guidebookAccepted: true } } : {}),
      ...(imported ? { registration: { paid: false, importedAt: now, importedBy: "staff" } } : {}),
      ...(withdrawn ? { withdrawnAt: now } : {}), ...(submitted ? { submittedAt: now } : {}),
    }).returning();
    for (const [i, person] of people.entries()) await ctx.insert(leagueTeamMembers).values({ teamId: id, season: leagueSeason, ownerId: person.id, joinedAt: now + i });
    return id;
  });
  return { teamId, people };
}

const pay = (t: Test, teamId: string, startedBy: string, reference: string, at = Date.now()) =>
  t.run((ctx) => ctx.insert(leaguePayments).values({ teamId, season: leagueSeason, reference, status: "paid", method: "qris", amount: 71000, wave: "early", startedBy, createdAt: at, updatedAt: at, paidAt: at }));
const removal = (t: Test, teamId: string, captainId: string, targetId: string, at: number) =>
  t.run((ctx) => ctx.insert(leagueWithdrawals).values({ teamId, season: leagueSeason, ownerId: captainId, kind: "removal", targetId, captainReason: "Tidak pernah hadir.", key: `r/${targetId}`, name: "keluar.pdf", size: 2048, state: "waiting", createdAt: at, checkedAt: at }));

const list = { search: "", track: "all", standing: "all" as const, registration: "all" as const, page: 1, pageSize: 25 };
describe("the season's teams for staff", () => {
  it("counts each registration state, filters by track, standing and registration, and pages", async () => {
    const t = await setup();
    const owner = await account(t, "owner@example.com", { participant: false, member: true });
    const now = Date.now();
    const paid = await team(t, "lunas", { size: 3, payBy: now + 24 * hour });
    await pay(t, paid.teamId, paid.people[0].id, "TL-1");
    await team(t, "tunggu", { payBy: now + 24 * hour });
    await team(t, "lewat", { payBy: now - hour });
    await team(t, "impor", { imported: true, track: "uiux" });
    await team(t, "sendiri", { size: 1 });
    await team(t, "yatim", { captain: false, track: "business" });

    const all = await owner.query(teams, list);
    expect(all.counts).toEqual({ none: 2, pending: 2, lapsed: 1, paid: 1 });
    expect(all).toMatchObject({ all: 6, total: 6, page: 1, pageCount: 1 });
    // By track, then by name.
    expect(all.rows.map((row) => [row.name, row.registration, row.standing])).toEqual([
      ["Tim yatim", "none", "flagged"], ["Tim lewat", "lapsed", "complete"], ["Tim lunas", "paid", "complete"], ["Tim sendiri", "none", "forming"], ["Tim tunggu", "pending", "complete"], ["Tim impor", "pending", "complete"],
    ]);
    expect(all.season).toEqual({
      teams: 6, people: 12,
      tracks: [
        { track: "software", name: "Software Development", teams: 4, paid: 1, forming: 1 },
        { track: "uiux", name: "UI/UX Design", teams: 1, paid: 0, forming: 0 },
        { track: "business", name: "Business Plan", teams: 1, paid: 0, forming: 0 },
      ],
    });

    const pending = await owner.query(teams, { ...list, registration: "pending" });
    expect(pending.rows.map((row) => row.name)).toEqual(["Tim tunggu", "Tim impor"]);
    expect(pending).toMatchObject({ all: 6, total: 2 });
    const software = await owner.query(teams, { ...list, track: "software", standing: "complete" });
    expect(software.rows.map((row) => row.name)).toEqual(["Tim lewat", "Tim lunas", "Tim tunggu"]);
    // The counts follow the track and standing, not the registration tab.
    expect(software.counts).toEqual({ none: 0, pending: 1, lapsed: 1, paid: 1 });
    // Pages, and a page past the end comes back as the last one.
    const last = await owner.query(teams, { ...list, page: 9, pageSize: 10 });
    expect(last).toMatchObject({ page: 1, pageCount: 1 });
    const small = await owner.query(teams, { ...list, page: 9, pageSize: 2 });
    expect(small).toMatchObject({ page: 3, pageCount: 3, pageSize: 2 });
    expect(small.rows.map((row) => row.name)).toEqual(["Tim tunggu", "Tim impor"]);
  });

  it("gives a row's lock, documents, captain contact and members, linking only members", async () => {
    const t = await setup();
    const owner = await account(t, "owner@example.com", { participant: false, member: true });
    const now = Date.now();
    const done = await team(t, "rampung", { payBy: now + 24 * hour });
    await t.run((ctx) => ctx.insert(memberProfiles).values({ ownerId: done.people[1].id, fullName: "Nama rampung-1", campus: "IPB University", studyProgram: "Ilmu Komputer", nextStep: 4, revision: 1, updatedAt: now, memberType: "member", completedAt: now }));
    await pay(t, done.teamId, done.people[0].id, "TL-2");
    for (const person of done.people) for (const kind of ["pelajar", "instagram", "twibbon"]) {
      await t.run((ctx) => ctx.insert(leagueDocuments).values({
        teamId: done.teamId, season: leagueSeason, ownerId: person.id, kind, format: "jpg", key: `k/${person.id}/${kind}`, name: `${kind}.jpg`, type: "image/jpeg", size: 2048,
        status: "stored", sha256: "0".repeat(64), review: "accepted", createdBy: person.id, createdAt: now, checkedAt: now,
      }));
    }
    const [row] = (await owner.query(teams, list)).rows;
    expect(row).toMatchObject({
      name: "Tim rampung", code: "CRAMPUNG", trackName: "Software Development", registration: "paid", accepted: true, documents: { accepted: 6, needed: 6 }, withdrawnAt: null,
      lock: { wave: "early", price: 70000, payBy: now + 24 * hour, guidebookAccepted: true },
      captain: { name: "Nama rampung-0", email: "rampung-0@example.com" },
      members: [{ ownerId: done.people[0].id, name: "Nama rampung-0", captain: true, member: false }, { ownerId: done.people[1].id, name: "Nama rampung-1", captain: false, member: true }],
      pendingRemovals: [],
    });
  });

  it("searches team names, codes and members, and captains' emails when the search holds @", async () => {
    const t = await setup();
    const owner = await account(t, "owner@example.com", { participant: false, member: true });
    await team(t, "garuda");
    await team(t, "rimba", { track: "uiux" });
    const names = async (search: string) => (await owner.query(teams, { ...list, search })).rows.map((row) => row.name);
    expect(await names("garu")).toEqual(["Tim garuda"]);
    expect(await names("crimba")).toEqual(["Tim rimba"]);
    expect(await names("nama rimba-1")).toEqual(["Tim rimba"]);
    expect(await names("garuda-0@example")).toEqual(["Tim garuda"]);
    // A teammate's email finds nothing: only the captain's is the team's contact.
    expect(await names("rimba-1@example.com")).toEqual([]);
  });

  it("puts a team whose captain asked to remove a member first, with the request", async () => {
    const t = await setup();
    const owner = await account(t, "owner@example.com", { participant: false, member: true });
    const now = Date.now();
    await team(t, "awal");
    const later = await team(t, "zebra", { size: 3 });
    const sooner = await team(t, "yoyo", { size: 3, track: "uiux" });
    await removal(t, later.teamId, later.people[0].id, later.people[2].id, now - hour);
    await removal(t, sooner.teamId, sooner.people[0].id, sooner.people[1].id, now - 2 * hour);
    const { rows } = await owner.query(teams, list);
    expect(rows.map((row) => row.name)).toEqual(["Tim yoyo", "Tim zebra", "Tim awal"]);
    expect(rows[1].pendingRemovals).toEqual([{
      withdrawalId: expect.any(String), ownerId: later.people[2].id, member: "Nama zebra-2", captain: "Nama zebra-0", reason: "Tidak pernah hadir.", askedAt: now - hour, file: { name: "keluar.pdf", size: 2048 },
    }]);
  });
});

describe("the tab counts", () => {
  it("counts teams, payments to check, works, and withdrawals for those who decide them", async () => {
    const t = await setup();
    const owner = await account(t, "owner@example.com", { participant: false, member: true });
    const twice = await team(t, "dua", { submitted: true });
    await pay(t, twice.teamId, twice.people[0].id, "TL-3");
    await pay(t, twice.teamId, twice.people[0].id, "TL-4");
    const other = await team(t, "satu", { size: 3 });
    await t.run((ctx) => ctx.insert(leaguePayments).values({ teamId: other.teamId, season: leagueSeason, reference: "TL-5", status: "expired", method: "qris", amount: 71000, wave: "early", startedBy: other.people[0].id, createdAt: 1, updatedAt: 1 }));
    await t.run((ctx) => ctx.insert(leaguePaymentEvents).values({ paymentTransactionId: "NG-9", receivedAt: Date.now(), outcome: "unmatched", amount: 71000 }));
    await removal(t, other.teamId, other.people[0].id, other.people[2].id, Date.now());
    await t.run((ctx) => ctx.insert(leagueWithdrawals).values({ teamId: twice.teamId, season: leagueSeason, ownerId: twice.people[1].id, kind: "member", key: "m", name: "surat.pdf", size: 100, state: "refused", createdAt: 1, checkedAt: 1 }));

    expect(await owner.query(summary, {})).toEqual({
      teams: 2, payments: { attempts: 3, check: 2, log: 0 }, works: 1, withdrawals: { all: 2, waiting: 1, removals: 1 },
    });
    // Without league.withdrawals.review, no withdrawal counts.
    const viewer = await account(t, "lihat@example.com", { participant: false, member: true });
    await t.run(async (ctx) => {
      const [{ id: roleId }] = await ctx.insert(roles).values( { name: "Lihat Tech League", description: "", permissions: ["league.view"], updatedAt: 1, updatedBy: "test" }).returning();
      await ctx.insert(roleAssignments).values({ ownerId: viewer.id, roleId, assignedBy: "test", assignedAt: 1 });
    });
    expect(await viewer.query(summary, {})).toMatchObject({ teams: 2, withdrawals: null });
  });
});

describe("every team for the CSV and the import", () => {
  it("gives each team with its members' names and the captain's email", async () => {
    const t = await setup();
    const owner = await account(t, "owner@example.com", { participant: false, member: true });
    const garuda = await team(t, "garuda", { payBy: Date.now() + hour });
    // A member who has not confirmed a participant profile is named from their member profile.
    const late = await account(t, "baru@example.com", { participant: false, member: true, name: "Bima Baru" });
    await t.run((ctx) => ctx.insert(leagueTeamMembers).values({ teamId: garuda.teamId, season: leagueSeason, ownerId: late.id, joinedAt: Date.now() + 10 }));
    await team(t, "yatim", { captain: false });
    const rows = await owner.query(exportTeams, {});
    expect(rows.find((row) => row.name === "Tim garuda")).toMatchObject({
      code: "CGARUDAX", registration: null, paid: null, lock: { wave: "early" }, captain: { name: "Nama garuda-0", email: "garuda-0@example.com" },
      members: [{ name: "Nama garuda-0", captain: true }, { name: "Nama garuda-1", captain: false }, { name: "Bima Baru", captain: false }],
    });
    expect(rows.find((row) => row.name === "Tim yatim")).toMatchObject({ captain: null, standing: "flagged" });
    expect(teamsCsv(rows, Date.now()).split("\r\n")[1]).toContain("CGARUDAX,Tim garuda,Software Development,Anggota cukup,Menunggu pembayaran");
  });
});

describe("registration import and team deletion", () => {
  it("shows staff every team with members by name and only the captain's email", async () => {
    const { t, captain, code } = await world(await setup());
    const owner = await player(t, "owner@example.com");
    const member = await player(t, "anggota@example.com");
    setSystemTime(Date.now() + 1);
    await member.mutation(join, { code });
    const [team] = (await owner.query(teams, list)).rows;
    expect(team).toMatchObject({
      name: "Tim Hujan", standing: "complete", registration: "none",
      captain: { name: "Nama kapten", email: "kapten@example.com" },
      members: [{ ownerId: captain.id, name: "Nama kapten", captain: true }, { ownerId: member.id, name: "Nama anggota", captain: false }],
    });
    expect(JSON.stringify(team)).not.toContain("anggota@example.com");
  });

  it("imports registrations by the captain's email, keeps payment without a column, and returns unmatched emails", async () => {
    const { t, teamId } = await world(await setup());
    const owner = await player(t, "owner@example.com");
    expect(await owner.mutation(importRegistrations, { rows: [{ email: " Kapten@Example.com ", paid: false }, { email: "orang@example.com", paid: true }] }))
      .toEqual({ registered: 1, updated: 0, unchanged: 0, unmatched: ["orang@example.com"] });
    expect(((await t.run((db) => db.select().from(leagueTeams).where(eq(leagueTeams.id, teamId))))[0])!.registration).toMatchObject({ paid: false, importedBy: owner.id });
    expect(await owner.mutation(importRegistrations, { rows: [{ email: "kapten@example.com" }] })).toMatchObject({ unchanged: 1 });
    expect(await owner.mutation(importRegistrations, { rows: [{ email: "kapten@example.com", paid: true }] })).toMatchObject({ updated: 1 });
    expect((await owner.query(teams, list)).rows[0].registration).toBe("paid");
  });

  it("matches a mixed-case captain address after handover, not the former captain's address", async () => {
    const { t, captain, code } = await world(await setup());
    const owner = await player(t, "owner@example.com");
    const next = await player(t, "Baru@Example.com", { member: false });
    await next.mutation(join, { code });
    const member = (await teamOf(next)).members.find((row) => row.you)!;
    await captain.mutation(handOver, { memberId: member.id });
    expect(await owner.mutation(importRegistrations, { rows: [
      { email: "kapten@example.com", paid: false },
      { email: " baru@example.com ", paid: true },
      { email: "BARU@example.com" },
    ] })).toEqual({ registered: 1, updated: 0, unchanged: 1, unmatched: ["kapten@example.com"] });
    expect((await owner.query(exportTeams, {}))[0]).toMatchObject({
      captain: { email: "Baru@Example.com" }, registration: { paid: true },
    });
  });

  it("matches the last exported captain for equivalent addresses at the import batch limit", async () => {
    const t = await setup();
    const owner = await player(t, "owner@example.com");
    const older = await team(t, "lama");
    const newer = await team(t, "baru");
    await t.run(async (db) => {
      await db.update(authUser).set({ email: "élan@example.com" }).where(eq(authUser.id, older.people[0].id));
      await db.update(authUser).set({ email: "\t\u00a0ÉLAN@Example.com\r\n\ufeff" }).where(eq(authUser.id, newer.people[0].id));
    });
    const missing = Array.from({ length: registrationBatch - 1 }, (_, i) => ({ email: `missing${i}@example.com` }));
    const rows = [...missing, { email: " Élan@example.com ", paid: true }];
    await expect(owner.mutation(importRegistrations, { rows: [...rows, rows[0]] })).rejects.toMatchObject({ code: "VALIDATION" });
    expect(await owner.mutation(importRegistrations, { rows })).toEqual({
      registered: 1, updated: 0, unchanged: 0, unmatched: missing.map((row) => row.email),
    });
    expect(await owner.query(exportTeams, {})).toMatchObject([
      { name: "Tim lama", registration: null }, { name: "Tim baru", registration: { paid: true } },
    ]);
  });

  it("takes a deleted member out of their team: a deleted captain's team gets a new captain, a registered empty team is flagged", async () => {
    const { t, captain, teamId, code } = await world(await setup());
    const owner = await player(t, "owner@example.com");
    const member = await player(t, "anggota@example.com");
    setSystemTime(Date.now() + 1);
    await member.mutation(join, { code });
    expect(await owner.mutation(deleteAccount, { ownerId: captain.id, confirmName: "Nama kapten" })).toMatchObject({ leagueTeams: 1, leagueParticipants: 1 });
    expect(await t.run((ctx) => ctx.select().from(leagueParticipants).where(eq(leagueParticipants.ownerId, captain.id)))).toEqual([]);
    expect((await t.run((db) => db.select().from(leagueTeams).where(eq(leagueTeams.id, teamId))))[0]).toMatchObject({ captainId: member.id });
    expect(await rowsOf(t, teamId)).toHaveLength(1);

    await owner.mutation(importRegistrations, { rows: [{ email: "anggota@example.com", paid: true }] });
    await owner.mutation(deleteAccount, { ownerId: member.id, confirmName: "Nama anggota" });
    const [flagged] = (await owner.query(teams, list)).rows;
    expect(flagged).toMatchObject({ captain: null, members: [], standing: "flagged", registration: "paid" });

    // Whoever joins a flagged team with its link becomes its captain.
    const back = await player(t, "kembali@example.com");
    await back.mutation(join, { code });
    expect(await teamOf(back)).toMatchObject({ captain: true, standing: "forming" });

    // An unregistered team whose last member is deleted goes.
    const solo = await player(t, "sendiri@example.com");
    const soloTeam = await solo.mutation(create, { name: "Tim Sendiri", track: "business" });
    await owner.mutation(deleteAccount, { ownerId: solo.id, confirmName: "Nama sendiri" });
    expect((await t.run((db) => db.select().from(leagueTeams).where(eq(leagueTeams.id, soloTeam))))[0]).toBeUndefined();
  });
});
