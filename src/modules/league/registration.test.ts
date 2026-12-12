import { afterEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { techLeague, techLeagueFees } from "../../../packages/shared/src/lib/tech-league";
import type { ApiTest } from "../../../test/api";
import { leaguePaymentLog, leaguePaymentLogTeams, leagueTeamMembers, leagueTeams } from "../../db/schema/league";
import { leave, removeMember } from "./manage";
import { staffLockOf } from "./mine";
import { register } from "./registration";
import { create, join, saveProfile } from "./teams";
import { account, at, leagueTests, profileValues, rowsOf, teamOf } from "./teams.testing";

const setup = leagueTests();
const readTeam = async (t: ApiTest, id: string) => (await t.run((db) => db.select().from(leagueTeams).where(eq(leagueTeams.id, id))))[0];

describe("league registration, Daftar (#459)", () => {
  const wib = (iso: string) => Date.parse(iso);
  const payByOn = (day: string) => wib(`${day}T23:59:59.999+07:00`);
  /** Moves the payment settings in `techLeagueFees`, as an edit there and a deploy would; put back after each test. */
  const planned = { ...techLeagueFees.payment };
  const payment = (values: Partial<typeof planned>) => Object.assign(techLeagueFees.payment, values);
  afterEach(() => { payment(planned); });
  /** A captain and a teammate, both with participant profiles, in a team formed at `iso`. */
  async function team(iso: string, env: Record<string, string> = {}) {
    at(iso);
    const t = await setup(env);
    const captain = await account(t, "kapten@example.com");
    const teamId = await captain.mutation(create, { name: "Tim Hujan", track: "software" });
    const member = await account(t, "anggota@example.com");
    await member.mutation(join, { code: (await teamOf(captain)).inviteCode! });
    return { t, captain, member, teamId };
  }

  it("locks the early wave on 7 December at its price, Rp69.000, and stores the deadline, three WIB days counting that day", async () => {
    const { t, captain, member, teamId } = await team("2026-12-07T14:30:00+07:00");
    const lock = { wave: "early" as const, price: 69000, payBy: payByOn("2026-12-09"), lockedAt: Date.now() };
    expect(await captain.mutation(register, { accepted: true })).toEqual(lock);
    const log = await t.run((db) => db.select().from(leaguePaymentLog));
    expect(log).toMatchObject([{ teamId, actorId: captain.id, price: 69000, kind: "locked", payBy: lock.payBy }]);
    const stored = (await readTeam(t, teamId))!.registrationLock;
    expect(stored).toMatchObject({ wave: "early", price: 69000, payBy: payByOn("2026-12-09"), lockedAt: Date.now(), lockedBy: captain.id, termsAcceptedAt: Date.now() });
    expect(await teamOf(member)).toMatchObject({ lock, registration: null, members: [{ profile: true }, { profile: true }] });
    expect(staffLockOf(await readTeam(t, teamId))).toMatchObject(lock);
  });

  it("asks the captain to accept their category's guidebook too once its link is set, and keeps whether it was part of it", async () => {
    const { t, captain, teamId } = await team("2026-12-07T15:00:00+07:00");
    const books = { ...techLeague.guidebooks };
    try {
      Object.assign(techLeague.guidebooks, { general: null, software: null, uiux: null, business: null });
      await expect(captain.mutation(register, { accepted: false })).rejects.toMatchObject({ code: "VALIDATION", message: expect.not.stringMatching(/guidebook/) });
      // Another category's guidebook is not this Software Development team's (#512).
      Object.assign(techLeague.guidebooks, { uiux: "https://example.com/uiux.pdf" });
      await expect(captain.mutation(register, { accepted: false })).rejects.toMatchObject({ code: "VALIDATION", message: expect.not.stringMatching(/guidebook/) });
      Object.assign(techLeague.guidebooks, { software: "https://example.com/software.pdf" });
      await expect(captain.mutation(register, { accepted: false })).rejects.toMatchObject({ code: "VALIDATION", message: expect.stringMatching(/guidebook/) });
      await captain.mutation(register, { accepted: true });
    } finally {
      Object.assign(techLeague.guidebooks, books);
    }
    expect(await readTeam(t, teamId)).toMatchObject({ registrationLock: { guidebookAccepted: true } });
    expect(staffLockOf(await readTeam(t, teamId))).toMatchObject({ guidebookAccepted: true });
    // A lock from before this was kept reads as unknown.
    await t.run(async (ctx) => {
      const older = { ...((await ctx.select().from(leagueTeams).where(eq(leagueTeams.id, teamId)))[0])!.registrationLock! };
      delete older.guidebookAccepted;
      await ctx.update(leagueTeams).set({ registrationLock: older }).where(eq(leagueTeams.id, teamId));
    });
    expect(staffLockOf(await readTeam(t, teamId))).toMatchObject({ guidebookAccepted: null });
  });

  it.each([
    ["2026-12-09T23:59:59+07:00", "early", 69000, "2026-12-11"],
    ["2026-12-10T10:00:00+07:00", "regular", 79000, "2026-12-12"],
    ["2027-01-04T23:59:59+07:00", "regular", 79000, "2027-01-06"],
  ])("at %s WIB locks the %s wave at %i, to pay by the end of %s", async (iso, wave, price, day) => {
    const { captain } = await team(iso);
    expect(await captain.mutation(register, { accepted: true })).toMatchObject({ wave, price, payBy: payByOn(day) });
  });

  it("waits in the break between waves, from 00.00 to 10.00 WIB on 10 December, naming the opening (#825)", async () => {
    const { t, captain, member, teamId } = await team("2026-12-09T20:00:00+07:00");
    const message = "Gelombang awal sudah ditutup. Registrasi reguler dibuka Kamis, 10 Desember 2026, pukul 10.00 WIB.";
    for (const iso of ["2026-12-10T00:00:00+07:00", "2026-12-10T09:59:59+07:00"]) {
      at(iso);
      await expect(captain.mutation(register, { accepted: true })).rejects.toMatchObject({ code: "CLOSED", message });
    }
    // Forming, joining and profiles carry on in the break; only Daftar waits.
    const other = await account(t, "lain@example.com");
    await other.mutation(create, { name: "Tim Lain", track: "uiux" });
    await member.mutation(saveProfile, profileValues);
    expect(await readTeam(t, teamId)).toMatchObject({ registrationLock: null });
    at("2026-12-10T10:00:00+07:00");
    expect(await captain.mutation(register, { accepted: true })).toEqual({ wave: "regular", price: 79000, payBy: payByOn("2026-12-12"), lockedAt: Date.now() });
  });

  it("keeps an early lock's price and deadline through the break (#825)", async () => {
    const { captain, member } = await team("2026-12-09T23:00:00+07:00");
    const first = await captain.mutation(register, { accepted: true });
    expect(first).toMatchObject({ wave: "early", price: 69000, payBy: payByOn("2026-12-11") });
    for (const iso of ["2026-12-10T00:00:00+07:00", "2026-12-10T10:00:00+07:00", "2026-12-11T23:59:59+07:00"]) {
      at(iso);
      expect(await captain.mutation(register, { accepted: true })).toEqual(first);
      expect((await teamOf(member)).lock).toEqual(first);
    }
  });

  it("keeps 12 December for a team that registered before payment opened, which has no deadline stored", async () => {
    const { t, captain, member, teamId } = await team("2026-12-07T14:30:00+07:00");
    const first = await captain.mutation(register, { accepted: true });
    // A lock made before payment opened on 7 December stored no deadline.
    await t.run(async (ctx) => {
      const older = { ...((await ctx.select().from(leagueTeams).where(eq(leagueTeams.id, teamId)))[0])!.registrationLock! };
      delete older.payBy;
      await ctx.update(leagueTeams).set({ registrationLock: older }).where(eq(leagueTeams.id, teamId));
    });
    if (!first) throw new Error("Missing first registration lock");
    const kept = { ...first, payBy: payByOn("2026-12-12") };
    expect((await teamOf(member)).lock).toEqual(kept);
    expect({ lock: staffLockOf(await readTeam(t, teamId)) }).toMatchObject({ lock: kept });
    // On 11 December the team still waits for payment instead of lapsing, so Daftar changes nothing.
    at("2026-12-11T08:00:00+07:00");
    expect(await captain.mutation(register, { accepted: true })).toEqual(kept);
  });

  it("keeps the deadline of a team that registered once payment was open", async () => {
    const { t, captain, member, teamId } = await team("2026-12-11T10:00:00+07:00");
    const lock = await captain.mutation(register, { accepted: true });
    expect(lock).toMatchObject({ wave: "regular", payBy: payByOn("2026-12-13") });
    expect(await readTeam(t, teamId)).toMatchObject({ registrationLock: { payBy: payByOn("2026-12-13") } });
    payment({ opensAt: "2026-12-15", windowDays: 5 });
    expect((await teamOf(member)).lock).toEqual(lock);
  });

  it("refuses once registration closes at the end of 4 January, WIB, though works are due on 6 January", async () => {
    const { captain } = await team("2027-01-04T20:00:00+07:00");
    for (const iso of ["2027-01-05T00:00:00+07:00", "2027-01-06T12:00:00+07:00"]) {
      at(iso);
      await expect(captain.mutation(register, { accepted: true })).rejects.toMatchObject({ code: "CLOSED" });
    }
  });

  it("changes nothing when pressed again while the lock holds, and locks the day's wave once it lapsed unpaid", async () => {
    const { captain, member } = await team("2026-12-08T10:00:00+07:00");
    const first = await captain.mutation(register, { accepted: true });
    at("2026-12-10T23:00:00+07:00");
    expect(await captain.mutation(register, { accepted: true })).toEqual(first);
    expect((await teamOf(member)).lock).toEqual(first);
    at("2026-12-11T08:00:00+07:00");
    expect(await captain.mutation(register, { accepted: true })).toEqual({ wave: "regular", price: 79000, payBy: payByOn("2026-12-13"), lockedAt: Date.now() });
  });

  it("is the captain's, with the terms accepted, and needs every teammate's profile and the minimum size", async () => {
    const { t, captain, member, teamId } = await team("2026-12-07T15:00:00+07:00");
    await expect(member.mutation(register, { accepted: true })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(captain.mutation(register, { accepted: false })).rejects.toMatchObject({ code: "VALIDATION" });
    // A member already in a team who has not confirmed their participant profile holds the team back.
    const earlier = await account(t, "lama@example.com", { participant: false });
    await t.run((ctx) => ctx.insert(leagueTeamMembers).values({ teamId, season: leagueSeason, ownerId: earlier.id, joinedAt: Date.now() + 1 }));
    expect((await teamOf(captain)).members.map((row) => row.profile)).toEqual([true, true, false]);
    await expect(captain.mutation(register, { accepted: true })).rejects.toMatchObject({ code: "INCOMPLETE", message: expect.stringContaining("Nama lama") });
    await member.mutation(leave, {});
    await earlier.mutation(saveProfile, profileValues);
    await earlier.mutation(leave, {});
    await expect(captain.mutation(register, { accepted: true })).rejects.toMatchObject({ code: "INCOMPLETE" });
    expect(await readTeam(t, teamId)).toMatchObject({ registrationLock: null });
  });

  it("locks the first wave before 7 December only where the deployment opens teams early, and keeps a locked team that empties", async () => {
    const { t, captain, member, teamId } = await team("2026-12-02T10:00:00+07:00", { LEAGUE_TEAMS_OPEN: "true" });
    expect(await captain.mutation(register, { accepted: true })).toMatchObject({ wave: "early", payBy: payByOn("2026-12-12") });
    const kept0 = (await readTeam(t, teamId))!;
    // A locked team's members leave only by a confirmed withdrawal (#589): neither leaving nor the captain's removal works.
    const rows = await rowsOf(t, teamId);
    const refused = (promise: Promise<unknown>) => promise.then(() => "OK", (error) => error.code as string);
    expect(await refused(member.mutation(leave, {}))).toBe("LOCKED");
    expect(await refused(captain.mutation(removeMember, { memberId: rows.find((row) => row.ownerId !== kept0.captainId)!.id }))).toBe("LOCKED");
    // Once the deadline to pay passes unpaid the lock has lapsed, and leaving works again; the emptied team is kept for staff.
    await t.run((ctx) => ctx.update(leagueTeams).set({ registrationLock: { ...kept0.registrationLock!, payBy: Date.now() - 1 } }).where(eq(leagueTeams.id, teamId)));
    await member.mutation(leave, {});
    await captain.mutation(leave, {});
    const kept = await readTeam(t, teamId);
    expect(kept).toMatchObject({ registrationLock: { wave: "early" } });
    expect(kept!.captainId).toBeNull();
  });

  it("logs one lock and one summary for concurrent registration and checks maintenance at write time", async () => {
    const { captain, t, teamId } = await team("2026-12-07T14:00:00+07:00");
    const [a, b] = await Promise.all([captain.mutation(register, { accepted: true }), captain.mutation(register, { accepted: true })]);
    expect(a).toEqual(b);
    expect(await t.run((db) => db.select().from(leaguePaymentLogTeams))).toMatchObject([{ teamId, events: 1, kinds: { locked: 1 } }]);
    const other = await team("2026-12-07T15:00:00+07:00", { LEAGUE_MAINTENANCE: "registration", LEAGUE_MAINTENANCE_FROM: "2026-12-07T16:00:00+07:00" });
    at("2026-12-07T16:00:00+07:00");
    await expect(other.captain.mutation(register, { accepted: true })).rejects.toMatchObject({ code: "MAINTENANCE" });
    expect(await other.t.run((db) => db.select().from(leaguePaymentLog))).toEqual([]);
  });
});

it("lets teams form during a payment-only pause", async () => {
  const t = await setup({ LEAGUE_MAINTENANCE: "payment" });
  const captain = await account(t, "kapten@example.com");
  await captain.mutation(create, { name: "Tim Jeda", track: "business" });
  const member = await account(t, "test@example.com");
  await member.mutation(join, { code: (await teamOf(captain)).inviteCode! });
  expect(await captain.mutation(register, { accepted: true })).toMatchObject({ wave: "regular" });
});
