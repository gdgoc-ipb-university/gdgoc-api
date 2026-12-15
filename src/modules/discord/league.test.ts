import { afterEach, expect, it, mock } from "bun:test";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import type { ApiTest } from "../../../test/api";
import { discord, ids, joined, settings, work } from "../../../test/discord";
import { leagueWithdrawals } from "../../db/schema/league";
import { decide } from "../league/decisions";
import { changeTrack, handOver, removeMember } from "../league/manage";
import { register } from "../league/registration";
import { create, join } from "../league/teams";
import { account, leagueTests, teamOf } from "../league/teams.testing";

const setup = leagueTests();
afterEach(() => mock.restore());

// Consume only jobs the League mutations committed, including each owner's follow-up sync.
async function runChanges(t: ApiTest, owners: number) {
  for (let i = 0; i < owners; i++) {
    await work(t, "discordRoles.syncOwner");
    await work(t, "discordRoles.sync");
  }
}

async function team() {
  const t = await setup(settings);
  const bot = discord();
  const captain = await account(t, "kapten@example.com");
  const entrant = await account(t, "bima@example.com", { member: false });
  await joined(t, captain.id, "111");
  await joined(t, entrant.id, "222");
  const teamId = await captain.mutation(create, { name: "Tim Hujan", track: "software" });
  const code = (await teamOf(captain)).inviteCode!;
  await entrant.mutation(join, { code });
  await runChanges(t, 2);
  expect(bot.roles("111")).toEqual(new Set([ids.member, ids.verified, ids.league, ids["league-software"]]));
  expect(bot.roles("222")).toEqual(new Set([ids.league, ids["league-software"]]));
  return { t, bot, captain, entrant, teamId, code };
}

it("replaces the category role for the entire team when the captain changes track", async () => {
  const { t, bot, captain } = await team();
  await captain.mutation(changeTrack, { track: "uiux" });
  await runChanges(t, 2);
  expect(bot.roles("111")).toEqual(new Set([ids.member, ids.verified, ids.league, ids["league-uiux"]]));
  expect(bot.roles("222")).toEqual(new Set([ids.league, ids["league-uiux"]]));
});

it("makes no Discord calls on handover and removes only the former captain's League roles on removal", async () => {
  const { t, bot, captain, entrant } = await team();
  const calls = bot.calls.length;
  await captain.mutation(handOver, { memberId: (await teamOf(captain)).members.find((row) => !row.you)!.id });
  // The test queue has no background worker. Process any requests and their follow-up syncs before checking calls.
  for (const name of ["discordRoles.syncOwner", "discordRoles.sync"] as const) {
    const [queue] = await t.deps.db.$client`select count(*)::int as pending from pgboss.job where name = ${name} and state = 'created'`;
    for (let i = 0; i < queue.pending; i++) await work(t, name);
  }
  expect(bot.calls).toHaveLength(calls);

  await entrant.mutation(removeMember, { memberId: (await teamOf(entrant)).members.find((row) => !row.you)!.id });
  await runChanges(t, 1);
  expect(bot.roles("111")).toEqual(new Set([ids.member, ids.verified]));
  expect(bot.roles("222")).toEqual(new Set([ids.league, ids["league-software"]]));
});

it("removes League roles before registration and gives the new team's track on rejoin", async () => {
  const { t, bot, captain, entrant } = await team();
  const memberId = (await teamOf(captain)).members.find((row) => !row.you)!.id;
  await captain.mutation(removeMember, { memberId });
  await runChanges(t, 1);
  expect(bot.roles("222").size).toBe(0);
  expect(bot.roles("111")).toEqual(new Set([ids.member, ids.verified, ids.league, ids["league-software"]]));

  const other = await account(t, "lain@example.com", { member: false });
  await joined(t, other.id, "333");
  await other.mutation(create, { name: "Tim Lain", track: "business" });
  await entrant.mutation(join, { code: (await teamOf(other)).inviteCode! });
  await runChanges(t, 2);
  expect(bot.roles("222")).toEqual(new Set([ids.league, ids["league-business"]]));
});

it("removes only the confirmed target's roles, then the remaining team's League roles on withdrawal", async () => {
  const { t, bot, captain, entrant, teamId, code } = await team();
  const third = await account(t, "citra@example.com", { member: false });
  await joined(t, third.id, "333");
  await third.mutation(join, { code });
  await runChanges(t, 1);
  await captain.mutation(register, { accepted: true });
  const staff = await account(t, "owner@example.com", { participant: false });
  async function confirm(kind: "removal" | "team") {
    // As in convex/discordLeagueRoles.test.ts, the statement has already been verified and awaits staff.
    const [row] = await t.run((db) => db.insert(leagueWithdrawals).values({
      teamId, season: leagueSeason, ownerId: captain.id, kind, state: "waiting", createdAt: Date.now(),
      key: `withdrawals/${kind}.pdf`, name: "surat.pdf", size: 1000,
      ...(kind === "removal" ? { targetId: entrant.id, captainReason: "Tidak aktif." } : {}),
    }).returning({ id: leagueWithdrawals.id }));
    await staff.mutation(decide, { withdrawalId: row.id, decision: "confirmed" });
  }
  await confirm("removal");
  await runChanges(t, 1);
  expect(bot.roles("222").size).toBe(0);
  expect(bot.roles("111")).toEqual(new Set([ids.member, ids.verified, ids.league, ids["league-software"]]));
  expect(bot.roles("333")).toEqual(new Set([ids.league, ids["league-software"]]));

  await confirm("team");
  await runChanges(t, 2);
  expect(bot.roles("111")).toEqual(new Set([ids.member, ids.verified]));
  expect(bot.roles("333").size).toBe(0);
});
