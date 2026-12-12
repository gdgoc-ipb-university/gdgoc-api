import { afterEach, beforeEach, expect, it, mock } from "bun:test";
import { eq } from "drizzle-orm";
import { discordRoleMap } from "../../../packages/shared/src/lib/discord-roles";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { account } from "../../../test/accounts";
import { apiTest, type ApiTest } from "../../../test/api";
import { discord, ids, joined, link, settings, work } from "../../../test/discord";
import { discordLinks, discordRoleRemovals } from "../../db/schema/discord";
import { leagueParticipants } from "../../db/schema/league";
import { memberProfiles } from "../../db/schema/members";
import { member } from "../dashboard/member";
import { preview } from "./preview";
import { health, resync } from "./staff";

let t: ApiTest;
let bot: ReturnType<typeof discord>;
beforeEach(async () => { t = await apiTest(settings, { queue: true }); bot = discord(); });
afterEach(async () => { mock.restore(); await t.database.drop(); });

it("reports failures to staff, lets the owner advance a retry, and clears errors on success", async () => {
  const owner = await account(t, "owner@example.com");
  const user = await account(t, "ari@example.com");
  const args = { ownerId: user.id };
  expect(await owner.mutation(resync, args)).toMatchObject({ started: false, message: expect.stringContaining("menghubungkan") });
  await joined(t, user.id, "111", "pending");
  expect(await owner.mutation(resync, args)).toMatchObject({ started: false, message: expect.stringContaining("masuk server") });
  await t.deps.db.update(discordLinks).set({ joinStatus: "joined" });
  expect(await owner.mutation(resync, args)).toMatchObject({ started: true });
  bot.responses.push(Response.json({ retry_after: 60 }, { status: 429 }));
  await work(t);
  const failed = await link(t, user.id);
  expect(await owner.query(health, {})).toMatchObject({ failing: 1, failingMembers: [{ ownerId: user.id, name: "ari" }] });
  expect(await owner.query(member, args)).toMatchObject({ discordRoleSync: { configured: true }, discord: { roleError: failed.roleError } });
  await owner.mutation(resync, args);
  expect((await t.deps.boss!.getJobById("discordRoles.sync", failed.roleJobId!))?.state).toBe("cancelled");
  await work(t);
  expect(await owner.query(health, {})).toMatchObject({ failing: 0, failingMembers: [] });
  expect(await owner.query(member, args)).toMatchObject({ discord: { roles: ["member", "verified"], rolesSyncedAt: expect.any(Number), roleError: null } });
});

it("returns the first five names including entrants, total failures and latest removal error", async () => {
  const owner = await account(t, "owner@example.com");
  const db = t.deps.db;
  for (const [i, name] of ["edi", "ani", "dani", "citra", "fatimah", "budi"].entries()) {
    await joined(t, (await account(t, name + "@example.com")).id, String(111 + i));
  }
  await db.delete(memberProfiles).where(eq(memberProfiles.ownerId, "ani"));
  await db.insert(leagueParticipants).values({ ownerId: "ani", fullName: "Anisa", season: leagueSeason, institutionKind: "campus", campus: "IPB", studyProgram: "Ilkom", completedAt: 1, updatedAt: 1 });
  await db.update(discordLinks).set({ roleError: "refused" });
  await db.insert(discordRoleRemovals).values([
    { discordId: "999", requestedAt: 1, attempts: 1, lastError: "old" }, { discordId: "444", requestedAt: 2, attempts: 1, lastError: "new" },
  ]);
  const status = await owner.query(health, {});
  expect(status).toMatchObject({ configured: true, failing: 6, removals: 2, removalError: "new" });
  expect(status.failingMembers.map((item) => item.name)).toEqual(["Anisa", "budi", "citra", "dani", "edi"]);
  t.deps.config.discordRoles = discordRoleMap({ DISCORD_ROLE_IDS: "broken" });
  expect(await owner.query(health, {})).toMatchObject({ configured: false, problem: expect.stringContaining("DISCORD_ROLE_IDS"), failing: 0, removals: 0 });
  expect(await owner.mutation(resync, { ownerId: "ani" })).toMatchObject({ started: false, message: expect.stringContaining("DISCORD_ROLE_IDS") });
});

it("previews who would lose a proposed role without a configured map or any writes", async () => {
  t.deps.config.discordRoles = discordRoleMap({});
  for (const [i, name] of ["ari", "budi", "citra", "dani", "edi"].entries()) {
    const user = await account(t, name + "@example.com", { onboarded: i === 1 });
    await joined(t, user.id, String(111 + i), i === 2 ? "pending" : "joined");
    await t.deps.db.update(discordLinks).set({ creationTime: i }).where(eq(discordLinks.ownerId, user.id));
  }
  bot.roles().add(ids.member);
  bot.roles("112").add(ids.member);
  bot.responses.push(null, new Response(null, { status: 403 }), Response.json({ code: 10007 }, { status: 404 }));
  const args = { key: "member", roleId: ids.member };
  await expect(t.action(preview, { ...args, key: "wrong" })).rejects.toThrow(/tidak dikenal/);
  await expect(t.action(preview, { ...args, roleId: "123" })).rejects.toThrow(/bukan ID/);
  const result = await t.action(preview, args);
  expect(result.checked).toBe(3);
  expect(result.wouldLose).toEqual([{ discordId: "111", username: "ari" }]);
  expect(result.unread).toEqual([{ discordId: "114", error: expect.stringContaining("Manage Roles") }]);
  expect(bot.calls).toEqual(["GET 111", "GET 114", "GET 115"]);
  expect(await t.sent("discordRoles.sync")).toHaveLength(0);
});
