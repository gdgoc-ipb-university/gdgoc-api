import { afterEach, beforeEach, expect, it, mock } from "bun:test";
import { eq } from "drizzle-orm";
import { discordRoleMap } from "../../../packages/shared/src/lib/discord-roles";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { account } from "../../../test/accounts";
import { apiTest, type ApiTest } from "../../../test/api";
import { discord, ids, joined, link, settings, work } from "../../../test/discord";
import { discordLinks } from "../../db/schema/discord";
import { leagueTeamMembers, leagueTeams } from "../../db/schema/league";
import { memberProfiles } from "../../db/schema/members";
import { setActive, setMemberType } from "../dashboard/manage";
import { retryDelays } from "./api";
import { reconcile } from "./reconcile";
import { sync, syncOwner } from "./sync";

let t: ApiTest;
let bot: ReturnType<typeof discord>;
beforeEach(async () => { t = await apiTest(settings, { queue: true }); bot = discord(); });
afterEach(async () => { mock.restore(); await t.database.drop(); });
async function member() {
  const user = await account(t, "ari@example.com");
  await joined(t, user.id);
  return user;
}
const request = (ownerId = "ari") => syncOwner({ ...t.deps, signal: new AbortController().signal }, { ownerId });
const queued = async () => t.deps.boss!.getJobById("discordRoles.sync", (await link(t, "ari")).roleJobId!);

it("gives roles for confirmed tags, removing old roles first and preserving unrelated ones", async () => {
  const owner = await account(t, "owner@example.com");
  const { id: ownerId } = await member();
  bot.roles().add("manual");
  await owner.mutation(setMemberType, { ownerId, memberType: "core", division: "Technical" });
  await work(t, "discordRoles.syncOwner");
  await work(t);
  expect((await link(t, ownerId)).roles).toEqual(["member", "core", "technical", "verified"]);
  bot.calls.length = 0;
  await owner.mutation(setMemberType, { ownerId, memberType: "bod", division: "Media & Creative" });
  await work(t, "discordRoles.syncOwner");
  await work(t);
  expect(bot.calls).toEqual(["GET 111", `DELETE ${ids.core}`, `DELETE ${ids.technical}`, `PUT ${ids.bod}`, `PUT ${ids["media-creative"]}`]);
  for (const active of [false, true]) {
    await owner.mutation(setActive, { ownerId, active });
    await work(t, "discordRoles.syncOwner");
    await work(t);
    expect(bot.roles()).toEqual(new Set(active ? ["manual", ids.member, ids.verified, ids.bod, ids["media-creative"]] : ["manual"]));
  }
});

for (const [state, env] of [["absent", {}], ["malformed", { DISCORD_ROLE_IDS: "unknown=123" }]] as const) {
  it(`skips fresh and already queued role work when DISCORD_ROLE_IDS is ${state}`, async () => {
    await member();
    const enabled = t.config.discordRoles;
    const disabled = discordRoleMap(env);
    t.config.discordRoles = disabled;

    // No pending sync can mask a missing guard by coalescing these requests.
    await request();
    await reconcile({ ...t.deps, signal: new AbortController().signal }, {});
    expect(await t.sent("discordRoles.sync")).toEqual([]);

    t.config.discordRoles = enabled;
    await request();
    t.config.discordRoles = disabled;
    await work(t);
    expect(bot.calls).toEqual([]);
    expect(await t.sent("discordRoles.sync")).toHaveLength(1);
    expect((await link(t, "ari")).roleJobId).toBeNull();
  });
}

it("honours 429s on role changes, skips the rest of each run and stops at the retry bound", async () => {
  await member();
  await request();
  for (let i = 0; i <= retryDelays.length; i++) {
    bot.responses.push(null, Response.json({ retry_after: 2.5 }, { status: 429 }));
    const before = Date.now();
    await work(t);
    expect(bot.calls.splice(0)).toEqual(["GET 111", `PUT ${ids.member}`]);
    if (i === retryDelays.length) break;
    await request();
    expect((await queued())!.startAfter.getTime()).toBeGreaterThanOrEqual(before + 2500);
    expect((await link(t, "ari")).roleError).toContain("sibuk");
  }
  expect(await link(t, "ari")).toMatchObject({ roleJobId: null, roleError: expect.stringContaining("bermasalah") });
});

it("backs off on 5xx, keeps actionable errors but attempts other changes, and clears errors on success", async () => {
  await member();
  await request();
  bot.responses.push(new Response(null, { status: 503 }), null, new Response(null, { status: 403 }));
  const before = Date.now();
  await work(t);
  expect((await queued())!.startAfter.getTime()).toBeGreaterThanOrEqual(before + retryDelays[0]);
  await work(t);
  expect(await link(t, "ari")).toMatchObject({ roleJobId: null, roleError: expect.stringContaining("Member"), roles: ["verified"] });
  await request();
  await work(t);
  expect(await link(t, "ari")).toMatchObject({ roleError: null, roles: ["member", "verified"], rolesSyncedAt: expect.any(Number) });
  bot.responses.push(Response.json({ code: 10007 }, { status: 404 }));
  await request();
  await work(t);
  expect(await link(t, "ari")).toMatchObject({ roleJobId: null, roleError: expect.stringContaining("tidak ada di server") });
});

it("coalesces changes before a run and reruns once when a change arrives during a run", async () => {
  await member();
  await request();
  await request();
  expect(await t.sent("discordRoles.sync")).toHaveLength(1);
  const boss = t.deps.boss!;
  const [job] = await boss.fetch<Record<string, unknown>>("discordRoles.sync", { ignoreStartAfter: true });
  await request();
  await request();
  expect((await link(t, "ari")).roleRerun).toBe(true);
  const ctx = { ...t.deps, signal: new AbortController().signal, jobId: job!.id };
  await sync(ctx, job!.data);
  await sync(ctx, job!.data); // stale delivery
  expect(await t.sent("discordRoles.sync")).toHaveLength(2);
  expect(bot.calls.filter((call) => call === "GET 111")).toHaveLength(1);
  await work(t);
  expect(await link(t, "ari")).toMatchObject({ roleRerun: null, roleJobId: null });
});

it("tracks Tech League membership, track changes, exits and withdrawals for members and entrants without a profile", async () => {
  await member();
  const { id } = await account(t, "andi@example.com");
  await joined(t, id, "222");
  const { db } = t.deps;
  await db.delete(memberProfiles).where(eq(memberProfiles.ownerId, id));
  const team = { id: "team", season: leagueSeason, code: "T", name: "Team", inviteToken: "invite", createdBy: id, createdAt: 1, updatedAt: 1 };
  await db.insert(leagueTeams).values({ ...team, track: "software" });
  await db.insert(leagueTeamMembers).values(["ari", id].map((ownerId) => ({ ownerId, teamId: team.id, season: leagueSeason, joinedAt: 1 })));
  async function check(category: string | null, ari = category) {
    for (const ownerId of ["ari", id]) { await request(ownerId); await work(t); }
    expect((await link(t, id)).roles).toEqual(category ? ["league", category] : []);
    expect((await link(t, "ari")).roles).toEqual(["member", "verified", ...(ari ? ["league", ari] : [])]);
  }
  await check("league-software");
  await db.update(leagueTeams).set({ track: "uiux", captainId: "ari" });
  await check("league-uiux");
  await db.update(leagueTeamMembers).set({ season: "previous" }).where(eq(leagueTeamMembers.ownerId, "ari"));
  await check("league-uiux", null);
  await db.update(leagueTeams).set({ withdrawnAt: Date.now() });
  await check(null);
  await db.update(leagueTeams).set({ withdrawnAt: null, track: "business" });
  await check("league-business", null);
  await db.delete(leagueTeamMembers);
  await check(null);
});

it("recovers converted job IDs and gives Member and Verified only after onboarding finishes", async () => {
  const user = await account(t, "ari@example.com", { onboarded: false });
  await joined(t, user.id);
  await t.deps.db.update(discordLinks).set({ roleJobId: "old-convex-id" });
  await request();
  await work(t);
  expect((await link(t, "ari")).roles).toEqual([]);
  await t.deps.db.update(memberProfiles).set({ completedAt: Date.now(), memberType: "core", division: "Technical" });
  await request();
  await work(t);
  expect((await link(t, "ari")).roles).toEqual(["member", "verified"]);
});
