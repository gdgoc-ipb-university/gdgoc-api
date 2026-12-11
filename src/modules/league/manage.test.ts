import { describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { and, eq } from "drizzle-orm";
import { inviteCodePattern, leagueSeason } from "../../../packages/shared/src/lib/league-team";
import type { ApiTest } from "../../../test/api";
import { leagueParticipants, leagueTeamMembers, leagueTeams } from "../../db/schema/league";
import { assignInviteCodes, changeTrack, handOver, leave, removeMember, rename, rotateInvite } from "./manage";
import { mine } from "./mine";
import { create, invite, join } from "./teams";
import { account, at, leagueTests, rowsOf, teamOf, world } from "./teams.testing";

const setup = leagueTests();
const readTeam = async (t: ApiTest, id: string) => (await t.run((db) => db.select().from(leagueTeams).where(eq(leagueTeams.id, id))))[0] ?? null;

describe("managing a team", () => {
  it("refuses an old or wrong invite code once the captain replaces it, and takes the new one in a link", async () => {
    const { t, captain, code } = await world(await setup());
    const fresh = await captain.mutation(rotateInvite, {});
    expect(fresh).not.toBe(code);
    const member = await account(t, "anggota@example.com");
    expect(await member.query(invite, { code })).toBeNull();
    expect(await member.query(invite, { code: "not a code" })).toBeNull();
    expect(await member.query(invite, { code: "abcdefghijABCDEFGHIJ_-" })).toBeNull();
    await expect(member.mutation(join, { code })).rejects.toThrow("tidak berlaku");
    await member.mutation(join, { code: `https://league.gdgocipb.com/daftar?undangan=${fresh}` });
    await expect(member.mutation(rotateInvite, {})).rejects.toThrow("Hanya kapten");
  });

  it("replaces the invite code with one that no other team holds", async () => {
    const { t, code } = await world(await setup());
    const other = await account(t, "lain@example.com");
    await other.mutation(create, { name: "Tim Lain", track: "uiux" });
    // The first draw repeats the other team's code, so the rotation draws again.
    const alphabet = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
    const draws = [code, "ABCD2345"];
    const random = spyOn(crypto, "getRandomValues").mockImplementation(((array: Uint8Array) => {
      array.set([...draws.shift()!].map((char) => alphabet.indexOf(char)));
      return array;
    }) as typeof crypto.getRandomValues);
    try {
      expect(await other.mutation(rotateInvite, {})).toBe("ABCD2345");
      expect(random).toHaveBeenCalledTimes(2);
    } finally {
      random.mockRestore();
    }
  });

  it("gives teams from before invite codes a fresh one once, and their old links stop working", async () => {
    const { t, captain, teamId } = await world(await setup());
    const old = "abcdefghijABCDEFGHIJ_-";
    await t.run((ctx) => ctx.update(leagueTeams).set({ inviteToken: old }).where(eq(leagueTeams.id, teamId)));
    // Between the release and the migration, the captain has no code to share, and the old link opens nothing.
    expect(await teamOf(captain)).toMatchObject({ captain: true, inviteCode: null });
    const member = await account(t, "anggota@example.com");
    expect(await member.query(invite, { code: `https://league.gdgocipb.com/daftar?undangan=${old}` })).toBeNull();
    // A captain who makes a code in that gap keeps it.
    const early = await account(t, "awal@example.com");
    const earlyId = await early.mutation(create, { name: "Tim Awal", track: "uiux" });
    await t.run((ctx) => ctx.update(leagueTeams).set({ inviteToken: "zyxwvutsrqZYXWVUTSRQ-_" }).where(eq(leagueTeams.id, earlyId)));
    const made = await early.mutation(rotateInvite, {});

    expect(await t.mutation(assignInviteCodes, {})).toEqual({ assigned: 1, unchanged: 1 });
    const codes = await t.run(async (ctx) => (await ctx.select().from(leagueTeams).orderBy(leagueTeams.id)).map((team) => team.inviteToken));
    for (const code of codes) expect(code).toMatch(inviteCodePattern);
    expect(new Set(codes).size).toBe(2);
    expect(codes).toContain(made);
    expect(await t.mutation(assignInviteCodes, {})).toEqual({ assigned: 0, unchanged: 2 });
    expect(await t.run(async (ctx) => (await ctx.select().from(leagueTeams).orderBy(leagueTeams.id)).map((team) => team.inviteToken))).toEqual(codes);

    const { inviteCode } = await teamOf(captain);
    expect(codes).toContain(inviteCode!);
    await member.mutation(join, { code: inviteCode! });
    expect(await rowsOf(t, teamId)).toHaveLength(2);
  });

});
