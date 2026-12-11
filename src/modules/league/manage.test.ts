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

  it("lets only the captain hand over, remove, rename and change the track, and locks the track after a submission", async () => {
    const { t, captain, teamId, code } = await world(await setup());
    const member = await account(t, "anggota@example.com");
    const third = await account(t, "ketiga@example.com");
    for (const caller of [member, third]) { setSystemTime(Date.now() + 1); await caller.mutation(join, { code }); }
    const rows = await rowsOf(t, teamId);
    const rowOf = (id: string) => rows.find((row) => row.ownerId === id)!.id;

    await expect(member.mutation(rename, { name: "Bukan Kapten" })).rejects.toThrow("Hanya kapten");
    await expect(member.mutation(removeMember, { memberId: rowOf(third.id) })).rejects.toThrow("Hanya kapten");
    await expect(member.mutation(changeTrack, { track: "uiux" })).rejects.toThrow("Hanya kapten");
    await expect(member.mutation(handOver, { memberId: rowOf(member.id) })).rejects.toThrow("Hanya kapten");
    await expect(captain.mutation(handOver, { memberId: rowOf(captain.id) })).rejects.toThrow("anggota lain");

    await captain.mutation(rename, { name: "Tim Pelangi" });
    await captain.mutation(changeTrack, { track: "uiux" });
    const before = await readTeam(t, teamId);
    expect(before).toMatchObject({ name: "Tim Pelangi", track: "uiux" });
    await captain.mutation(removeMember, { memberId: rowOf(third.id) });
    expect(await third.query(mine, {})).toMatchObject({ eligible: true, openEarly: false, team: null });

    // Removing a member replaced the invite code (#672); handing over passes the new one on.
    const { inviteCode: replaced } = await teamOf(captain);
    await captain.mutation(handOver, { memberId: rowOf(member.id) });
    expect(await teamOf(member)).toMatchObject({ captain: true, inviteCode: replaced });
    expect(await teamOf(captain)).toMatchObject({ captain: false, inviteCode: null });

    await t.run((ctx) => ctx.update(leagueTeams).set({ submittedAt: Date.now() }).where(eq(leagueTeams.id, teamId)));
    await expect(member.mutation(changeTrack, { track: "business" })).rejects.toThrow("setelah timmu mengumpulkan");
    expect((await readTeam(t, teamId))!.code).toBe(before!.code);
  });

  it("passes captaincy to the earliest member when the captain leaves, and deletes the team when the last one goes", async () => {
    const { t, captain, teamId, code } = await world(await setup());
    const second = await account(t, "kedua@example.com");
    const third = await account(t, "ketiga@example.com");
    await second.mutation(join, { code });
    setSystemTime(Date.now() + 1);
    await third.mutation(join, { code });
    await captain.mutation(leave, {});
    expect(await readTeam(t, teamId)).toMatchObject({ captainId: second.id });
    await third.mutation(leave, {});
    await second.mutation(leave, {});
    expect(await readTeam(t, teamId)).toBeNull();
    expect(await rowsOf(t, teamId)).toHaveLength(0);
    await expect(second.mutation(leave, {})).rejects.toThrow("belum punya tim");
  });

  it("keeps teams that exist manageable while registration is closed", async () => {
    at("2027-01-04T12:00:00+07:00");
    const { t, captain, teamId, code } = await world(await setup());
    const [member, third] = [await account(t, "anggota@example.com"), await account(t, "ketiga@example.com")];
    for (const caller of [member, third]) { setSystemTime(Date.now() + 1); await caller.mutation(join, { code }); }
    const rowOf = async (id: string) => (await rowsOf(t, teamId)).find((row) => row.ownerId === id)!.id;
    at("2027-01-08T12:00:00+07:00");

    await captain.mutation(rename, { name: "Tim Pelangi" });
    await captain.mutation(changeTrack, { track: "uiux" });
    expect(await captain.mutation(rotateInvite, {})).not.toBe(code);
    await captain.mutation(removeMember, { memberId: await rowOf(third.id) });
    await captain.mutation(handOver, { memberId: await rowOf(member.id) });
    expect(await teamOf(member)).toMatchObject({ name: "Tim Pelangi", track: "uiux", captain: true, members: [{ name: "Nama kapten" }, { name: "Nama anggota" }] });
    await captain.mutation(leave, {});
    expect(await teamOf(member)).toMatchObject({ captain: true, members: [{ name: "Nama anggota" }] });
    // Someone who left cannot come back, since that is joining.
    const { inviteCode } = await teamOf(member);
    await expect(captain.mutation(join, { code: inviteCode! })).rejects.toMatchObject({ code: "CLOSED" });
  });
});

describe("a captain removes a member (#672)", () => {
  /** A captain with two teammates, all with participant profiles. */
  async function three() {
    const { t, captain, teamId, code } = await world(await setup());
    const [member, third] = [await account(t, "anggota@example.com"), await account(t, "ketiga@example.com")];
    for (const caller of [member, third]) { setSystemTime(Date.now() + 1); await caller.mutation(join, { code }); }
    const rowOf = async (id: string) => (await rowsOf(t, teamId)).find((row) => row.ownerId === id)!.id;
    return { t, captain, member, third, teamId, code, rowOf };
  }
  const participantOf = async (t: ApiTest, ownerId: string) => (await t.run((db) => db.select().from(leagueParticipants)
    .where(and(eq(leagueParticipants.ownerId, ownerId), eq(leagueParticipants.season, leagueSeason)))))[0];

  it("takes the member out before Daftar, replaces the invite code, and tells the member who removed them", async () => {
    const { t, captain, third, teamId, code, rowOf } = await three();
    await captain.mutation(removeMember, { memberId: await rowOf(third.id) });

    expect((await rowsOf(t, teamId)).map((row) => row.ownerId)).not.toContain(third.id);
    expect(await teamOf(captain)).toMatchObject({ members: [{ name: "Nama kapten" }, { name: "Nama anggota" }] });
    expect(await third.query(mine, {})).toMatchObject({ eligible: true, team: null, removal: { teamName: "Tim Hujan", captainName: "Nama kapten", at: Date.now() } });
    // The code they joined with no longer opens the team, so the removal is not one click from undone.
    const { inviteCode } = await teamOf(captain);
    expect(inviteCode).toMatch(inviteCodePattern);
    expect(inviteCode).not.toBe(code);
    expect(await third.query(invite, { code })).toBeNull();
    await expect(third.mutation(join, { code })).rejects.toThrow("tidak berlaku");
  });

  it("lets the removed member form a team or join one while registration is open, and the note goes once they do", async () => {
    const { t, captain, member, third, rowOf } = await three();
    await captain.mutation(removeMember, { memberId: await rowOf(third.id) });
    await captain.mutation(removeMember, { memberId: await rowOf(member.id) });

    await third.mutation(create, { name: "Tim Baru", track: "uiux" });
    expect(await third.query(mine, {})).toMatchObject({ removal: null, team: { name: "Tim Baru", captain: true } });
    expect(await participantOf(t, third.id)).toMatchObject({ removal: null });
    // The captain may still invite someone back, with the new code.
    await member.mutation(join, { code: (await teamOf(captain)).inviteCode! });
    expect(await member.query(mine, {})).toMatchObject({ removal: null, team: { name: "Tim Hujan" } });
    expect(await participantOf(t, member.id)).toMatchObject({ removal: null });
  });

  it("refuses once the team is registered, where the captain asks the committee instead (D28), and changes nothing", async () => {
    const { t, captain, third, teamId, code, rowOf } = await three();
    await t.run((db) => db.update(leagueTeams).set({ registrationLock: {
      wave: "regular", price: 79000, lockedAt: Date.now(), lockedBy: captain.id, termsAcceptedAt: Date.now(), payBy: Date.now() + 10000,
    } }).where(eq(leagueTeams.id, teamId)));
    await expect(third.mutation(leave, {})).rejects.toMatchObject({ code: "LOCKED" });
    const refused = captain.mutation(removeMember, { memberId: await rowOf(third.id) });
    await expect(refused).rejects.toMatchObject({ code: "LOCKED", message: expect.stringContaining("surat pernyataan yang dikonfirmasi panitia") });
    expect(await rowsOf(t, teamId)).toHaveLength(3);
    expect(await teamOf(captain)).toMatchObject({ inviteCode: code });
    expect(await participantOf(t, third.id)).toMatchObject({ removal: null });

    // A team that staff imported as paid is registered too.
    await t.run((ctx) => ctx.update(leagueTeams).set({ registrationLock: null, registration: { paid: true, importedAt: Date.now(), importedBy: captain.id } }).where(eq(leagueTeams.id, teamId)));
    await expect(captain.mutation(removeMember, { memberId: await rowOf(third.id) })).rejects.toMatchObject({ code: "LOCKED" });
  });

  it("is the captain's alone, and no one can remove the captain", async () => {
    const { t, captain, member, third, teamId, rowOf } = await three();
    const other = await account(t, "lain@example.com");
    await other.mutation(create, { name: "Tim Lain", track: "business" });
    const [otherRow] = await t.run((db) => db.select().from(leagueTeamMembers).where(eq(leagueTeamMembers.ownerId, other.id)));

    for (const target of [third.id, captain.id]) {
      await expect(member.mutation(removeMember, { memberId: await rowOf(target) })).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    await expect(captain.mutation(removeMember, { memberId: await rowOf(captain.id) })).rejects.toThrow("Pilih anggota lain");
    await expect(captain.mutation(removeMember, { memberId: otherRow.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(other.mutation(removeMember, { memberId: await rowOf(captain.id) })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await rowsOf(t, teamId)).toHaveLength(3);
    expect(await readTeam(t, teamId)).toMatchObject({ captainId: captain.id });
  });
});

it("publishes a team notice only after a captain's edit commits", async () => {
  const { t, captain, teamId } = await world(await setup());
  const notices: string[] = [];
  const listener = await t.database.db.$client.listen("live", (body) => { notices.push(body); });
  try {
    await expect(captain.mutation(rename, { name: "" })).rejects.toMatchObject({ code: "VALIDATION" });
    await captain.mutation(rename, { name: "Tim Awan" });
    for (let i = 0; !notices.length && i < 100; i++) await Bun.sleep(10);
    expect(notices.map((body) => JSON.parse(body))).toEqual([{ topic: `team:${teamId}`, queries: ["league.mine"] }]);
  } finally {
    await listener.unlisten();
  }
});
