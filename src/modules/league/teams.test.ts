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
