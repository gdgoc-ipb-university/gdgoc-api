import { describe, expect, it, setSystemTime } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { formatInviteCode, inviteCodePattern, leagueSeason, leagueTeamSize, teamCodePattern } from "../../../packages/shared/src/lib/league-team";
import type { ApiTest } from "../../../test/api";
import { discordLinks, leagueParticipants, leaguePayments, leagueTeamMembers, leagueTeams, memberCards, memberProfiles } from "../../db/schema";
import { mine } from "./mine";
import { create, invite, join, maintenance, opensEarly, saveProfile, teamsRegistered } from "./teams";
import { account, at, leagueTests, profileValues, rowsOf, teamOf, world } from "./teams.testing";

const setup = leagueTests();

describe("league teams", () => {
  it("creates a team with the creator as captain, a team code for staff and an invite code only the captain sees", async () => {
    const { t, captain, teamId, code } = await world(await setup());
    const [team] = await t.run((db) => db.select().from(leagueTeams).where(eq(leagueTeams.id, teamId)));
    expect(team).toMatchObject({ name: "Tim Hujan", track: "software", captainId: captain.id });
    expect(team!.code).toMatch(teamCodePattern);
    expect(code).toMatch(inviteCodePattern);
    expect(await teamOf(captain)).toMatchObject({ captain: true, standing: "forming", members: [{ name: "Nama kapten", captain: true, you: true }] });

    const member = await account(t, "anggota@example.com");
    expect(await member.query(invite, { code })).toMatchObject({ name: "Tim Hujan", captain: "Nama kapten", members: 1, full: false, joined: false });
    // A code typed in lower case with its dash opens the same team.
    await member.mutation(join, { code: formatInviteCode(code).toLowerCase() });
    expect(await teamOf(member)).toMatchObject({ captain: false, inviteCode: null, standing: "complete" });
    // Participants never receive the team code, which is for staff and judges only.
    for (const sent of [await teamOf(captain), await teamOf(member), await member.query(invite, { code })]) {
      expect(sent).not.toHaveProperty("code");
      expect(JSON.stringify(sent)).not.toContain(team!.code);
    }
    // Joining twice changes nothing.
    await member.mutation(join, { code });
    expect(await rowsOf(t, teamId)).toHaveLength(2);
    expect(await t.sent("discordRoles.syncOwner")).toMatchObject([{ ownerId: captain.id }, { ownerId: member.id }]);
  });

  it("takes participants, members or not, and refuses a guest, an account without a profile and a deactivated member", async () => {
    const { t, code } = await world(await setup());
    const fresh = await account(t, "baru@example.com", { member: false, participant: false });
    const outsider = await account(t, "luar@example.com", { member: false });
    const member = await account(t, "anggota@example.com");
    const off = await account(t, "nonaktif@example.com", { deactivated: true });
    const refused = (code: string) => ({ code });

    expect(await t.query(mine, {})).toEqual({ eligible: false, reason: "signedOut", openEarly: false });
    await expect(t.mutation(join, { code })).rejects.toMatchObject(refused("UNAUTHENTICATED"));
    await expect(t.mutation(saveProfile, profileValues)).rejects.toMatchObject(refused("UNAUTHENTICATED"));

    expect(await fresh.query(mine, {})).toEqual({ eligible: false, reason: "profile", openEarly: false, prefill: { fromMember: false, values: { fullName: "baru", campus: "", studyProgram: "" } }, teamName: null });
    await expect(fresh.mutation(create, { name: "Tim Lain", track: "uiux" })).rejects.toMatchObject(refused("PROFILE"));
    await expect(fresh.mutation(join, { code })).rejects.toMatchObject(refused("PROFILE"));
    await expect(fresh.query(invite, { code })).rejects.toMatchObject(refused("PROFILE"));

    expect(await off.query(mine, {})).toEqual({ eligible: false, reason: "deactivated" });
    await expect(off.mutation(join, { code })).rejects.toMatchObject(refused("DEACTIVATED"));
    await expect(off.mutation(saveProfile, profileValues)).rejects.toMatchObject(refused("DEACTIVATED"));

    setSystemTime(Date.now() + 1);
    await outsider.mutation(join, { code });
    setSystemTime(Date.now() + 1);
    await member.mutation(join, { code });
    expect(await teamOf(outsider)).toMatchObject({ members: [{ name: "Nama kapten" }, { name: "Nama luar", you: true }, { name: "Nama anggota" }] });
    expect(await outsider.query(mine, {})).toMatchObject({ eligible: true, member: false, profile: { fullName: "Nama luar", institutionKind: "campus" } });
    expect(await member.query(mine, {})).toMatchObject({ eligible: true, member: true });
  });

  it("saves a participant profile from the minute registration opens, without making the account a member", async () => {
    at("2026-12-07T14:00:00+07:00");
    const t = await setup();
    const fresh = await account(t, "baru@example.com", { member: false, participant: false });
    await expect(fresh.mutation(saveProfile, { fullName: " ", institutionKind: "school", campus: "", studyProgram: "IPA" }))
      .rejects.toMatchObject({ code: "VALIDATION", fields: { fullName: expect.any(String), campus: expect.stringMatching(/sekolah/) } });
    await fresh.mutation(saveProfile, { fullName: "  Rania   Putri ", institutionKind: "school", campus: "SMAN 1 Bogor", studyProgram: "IPA" });
    const profile = { fullName: "Rania Putri", institutionKind: "school", campus: "SMAN 1 Bogor", studyProgram: "IPA" } as const;
    expect(await fresh.query(mine, {})).toMatchObject({ eligible: true, member: false, profile, team: null });
    await fresh.mutation(create, { name: "Tim Baru", track: "uiux" });
    const [saved] = await t.run((db) => db.select().from(leagueParticipants));
    expect(saved).toMatchObject({ ...profile, ownerId: fresh.id, season: leagueSeason, completedAt: Date.parse("2026-12-07T14:00:00+07:00") });
    // Editing keeps when it was completed.
    at("2026-12-08T09:00:00+07:00");
    await fresh.mutation(saveProfile, { ...profile, studyProgram: "IPS" });
    expect((await t.run((db) => db.select().from(leagueParticipants)))[0]).toMatchObject({ studyProgram: "IPS", completedAt: saved.completedAt, updatedAt: Date.parse("2026-12-08T09:00:00+07:00") });
    // Nothing a member has: no member profile (so no roster entry or member count), no member card, no Discord link.
    for (const table of [memberProfiles, memberCards, discordLinks] as const) expect(await t.run((ctx) => ctx.select().from(table))).toEqual([]);
  });

  it("prefills a member's form from their member profile, and confirming it leaves the member profile as it was", async () => {
    const { t, captain, teamId, code } = await world(await setup());
    const member = await account(t, "anggota@example.com", { participant: false });
    const memberProfile = () => t.run((ctx) => ctx.select().from(memberProfiles).where(eq(memberProfiles.ownerId, member.id)));
    const before = await memberProfile();
    await expect(member.mutation(join, { code })).rejects.toMatchObject({ code: "PROFILE" });
    const prefill = { fullName: "Nama anggota", institutionKind: "campus", campus: "IPB University", studyProgram: "Ilmu Komputer" } as const;
    expect(await member.query(mine, {})).toEqual({ eligible: false, reason: "profile", openEarly: false, prefill: { fromMember: true, values: prefill }, teamName: null });
    await member.mutation(saveProfile, { ...prefill, fullName: "Anggota Lengkap" });
    expect(await memberProfile()).toEqual(before);
    setSystemTime(Date.now() + 1);
    await member.mutation(join, { code });
    expect(await teamOf(captain)).toMatchObject({ members: [{ name: "Nama kapten" }, { name: "Anggota Lengkap" }] });

    // A member already in a team keeps their place and is named from the member profile until they confirm theirs.
    const earlier = await account(t, "lama@example.com", { participant: false });
    await t.run((ctx) => ctx.insert(leagueTeamMembers).values({ teamId, season: leagueSeason, ownerId: earlier.id, joinedAt: Date.now() + 1 }));
    expect(await earlier.query(mine, {})).toMatchObject({ eligible: false, reason: "profile", teamName: "Tim Hujan" });
    expect((await teamOf(captain)).members.map((row) => row.name)).toEqual(["Nama kapten", "Anggota Lengkap", "Nama lama"]);
  });

  it("keeps a member in one team per season and team names unique", async () => {
    const { t, code } = await world(await setup());
    const other = await account(t, "lain@example.com");
    await expect(other.mutation(create, { name: "tim hujan", track: "business" })).rejects.toThrow("sudah dipakai");
    await other.mutation(create, { name: "Tim Lain", track: "business" });
    await expect(other.mutation(join, { code })).rejects.toThrow("sudah punya tim");
    await expect(other.mutation(create, { name: "Tim Ketiga", track: "business" })).rejects.toThrow("sudah punya tim");
    expect(await other.query(invite, { code })).toMatchObject({ otherTeam: "Tim Lain", joined: false });
  });

  it(`stops at ${leagueTeamSize.max} members, and two joins racing for the last place cannot both get in`, async () => {
    const { t, teamId, code } = await world(await setup());
    for (let i = 1; i < leagueTeamSize.max - 1; i++) await (await account(t, `a${i}@example.com`)).mutation(join, { code });
    expect(await rowsOf(t, teamId)).toHaveLength(leagueTeamSize.max - 1);
    const [first, second] = [await account(t, "cepat@example.com"), await account(t, "lambat@example.com")];
    const results = await Promise.allSettled([first.mutation(join, { code }), second.mutation(join, { code })]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(String((results.find((result) => result.status === "rejected") as PromiseRejectedResult).reason)).toContain("sudah penuh");
    expect(await rowsOf(t, teamId)).toHaveLength(leagueTeamSize.max);
    expect(await (await account(t, "telat@example.com")).query(invite, { code })).toMatchObject({ full: true });
  });

});

describe("league team registration window", () => {
  const closed = (message: RegExp) => ({ code: "CLOSED", message: expect.stringMatching(message) });

  it("refuses to form or join a team before registration opens at 14.00 WIB on 7 December", async () => {
    const { t, code } = await world(await setup());
    const early = await account(t, "awal@example.com");
    at("2026-12-07T13:59:59+07:00");
    await expect(early.mutation(create, { name: "Tim Awal", track: "uiux" })).rejects.toMatchObject(closed(/dibuka/));
    await expect(early.mutation(join, { code })).rejects.toMatchObject(closed(/dibuka/));
    expect(await early.query(mine, {})).toMatchObject({ eligible: true, openEarly: false, team: null });
    at("2026-12-07T14:00:00+07:00");
    await early.mutation(join, { code });
    expect(await teamOf(early)).toMatchObject({ name: "Tim Hujan", standing: "complete" });
  });

  it("refuses to form or join a team once registration closes at the end of 4 January, WIB", async () => {
    at("2027-01-04T23:00:00+07:00");
    const { t, code } = await world(await setup());
    const late = await account(t, "telat@example.com");
    at("2027-01-05T00:00:00+07:00");
    await expect(late.mutation(create, { name: "Tim Telat", track: "business" })).rejects.toMatchObject(closed(/ditutup/));
    await expect(late.mutation(join, { code })).rejects.toMatchObject(closed(/ditutup/));
    expect(await late.query(mine, {})).toMatchObject({ eligible: true, openEarly: false, team: null });
  });

  it("rejects both concurrent joins before opening, after closing and during maintenance without changing the roster", async () => {
    const { t, teamId, code } = await world(await setup({
      LEAGUE_MAINTENANCE: "registration", LEAGUE_MAINTENANCE_FROM: "2026-12-11T12:00:00+07:00",
      LEAGUE_MAINTENANCE_UNTIL: "2026-12-11T13:00:00+07:00",
    }));
    const entrants = [await account(t, "satu@example.com"), await account(t, "dua@example.com")];
    const before = await rowsOf(t, teamId);
    for (const [time, error] of [
      ["2026-12-07T13:59:59+07:00", "CLOSED"],
      ["2026-12-11T12:00:00+07:00", "MAINTENANCE"],
      ["2027-01-05T00:00:00+07:00", "CLOSED"],
    ]) {
      at(time);
      const results = await Promise.allSettled(entrants.map((entrant) => entrant.mutation(join, { code })));
      for (const result of results) expect(result).toMatchObject({ status: "rejected", reason: { code: error } });
      expect(await rowsOf(t, teamId)).toEqual(before);
    }
  });

  it("opens early only on the staging switch and respects a maintenance window", async () => {
    at("2026-12-07T13:59:59+07:00");
    const t = await setup({ LEAGUE_TEAMS_OPEN: "1" });
    const fresh = await account(t, "early@example.com", { participant: false });
    await expect(fresh.mutation(saveProfile, profileValues)).rejects.toMatchObject({ code: "PROFILE_CLOSED" });
    expect(await t.query(opensEarly, {})).toBe(false);
    const stage = await setup({ LEAGUE_TEAMS_OPEN: "true", LEAGUE_MAINTENANCE: "registration", LEAGUE_MAINTENANCE_FROM: "2026-12-10T00:00:00+07:00" });
    expect(await stage.query(opensEarly, {})).toBe(true);
    const captain = await account(stage, "test@example.com", { participant: false });
    await captain.mutation(saveProfile, profileValues);
    await captain.mutation(create, { name: "Tim Uji", track: "uiux" });
    const code = (await teamOf(captain)).inviteCode!;
    const late = await account(stage, "late@example.com");
    at("2026-12-10T00:00:00+07:00");
    expect(await stage.query(maintenance, {})).toMatchObject({ parts: ["registration"] });
    await expect(late.mutation(join, { code })).rejects.toMatchObject({ code: "MAINTENANCE" });
    await expect(late.mutation(create, { name: "Tertunda", track: "uiux" })).rejects.toMatchObject({ code: "MAINTENANCE" });
  });
});

describe("the count of registered teams (#854)", () => {
  /** A team of the season with no members; `paid` puts a paid attempt on it, `imported` the import's paid record, `season` another season. */
  async function row(t: ApiTest, name: string, { paid = false, status = "paid" as "paid" | "pending", imported = false, withdrawn = false, season = leagueSeason as string } = {}) {
    return t.run(async (ctx) => {
      const now = Date.now();
      const [{ id: teamId }] = await ctx.insert(leagueTeams).values({
        season, name, track: "software", code: name.toUpperCase().slice(0, 6), inviteToken: name, createdBy: "x", createdAt: now, updatedAt: now,
        ...(imported ? { registration: { paid: true, importedAt: now, importedBy: "staff" } } : {}),
        ...(withdrawn ? { withdrawnAt: now } : {}),
      }).returning();
      if (paid) await ctx.insert(leaguePayments).values({ teamId, season, reference: `TL${name}`, status, method: "qris", amount: 71281, price: 69000, fee: 2281, wave: "early", startedBy: "x", createdAt: now, updatedAt: now });
      return teamId;
    });
  }

  it("counts the season's teams that paid or were imported as paid, without those that withdrew, never twice, and gives only the number", async () => {
    const t = await setup();
    await row(t, "lunas", { paid: true });
    const imported = await row(t, "impor", { imported: true });
    const [kind] = await t.run((db) => db.select({ type: sql<string>`jsonb_typeof(${leagueTeams.registration})` })
      .from(leagueTeams).where(eq(leagueTeams.id, imported)));
    expect(kind.type).toBe("object");
    expect(await t.query(teamsRegistered, {})).toBe(2);
    await t.run((db) => db.execute(sql`update league_teams set registration = to_jsonb(registration::text) where id = ${imported}`));
    expect(await t.query(teamsRegistered, {})).toBe(2);
    // Paid twice is still one team; paying and being imported is one too.
    const twice = await row(t, "ganda", { paid: true, imported: true });
    await t.run((ctx) => ctx.insert(leaguePayments).values({ teamId: twice, season: leagueSeason, reference: "TLganda2", status: "paid", method: "va", amount: 71281, wave: "early", startedBy: "x", createdAt: Date.now(), updatedAt: Date.now() }));
    await row(t, "mundur", { paid: true, withdrawn: true });
    await row(t, "menunggu", { paid: true, status: "pending" });
    await row(t, "belum");
    await row(t, "lama", { paid: true, season: "2025/26" });
    // No sign-in is needed, and what comes back is a bare number: no names, no split by category.
    expect(await t.query(teamsRegistered, {})).toBe(3);
  });

  it("is 0 before any team has paid", async () => {
    const t = await setup();
    await row(t, "belum");
    expect(await t.query(teamsRegistered, {})).toBe(0);
  });
});
