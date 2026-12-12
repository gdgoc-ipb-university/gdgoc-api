import { afterEach, beforeEach, expect, it, mock } from "bun:test";
import { eq } from "drizzle-orm";
import { discordRoleMap } from "../../../packages/shared/src/lib/discord-roles";
import { account } from "../../../test/accounts";
import { apiTest, type ApiTest } from "../../../test/api";
import { discord, ids, joined, link, settings, work } from "../../../test/discord";
import { authAccount } from "../../db/schema/auth";
import { discordLinks, discordRoleRemovals } from "../../db/schema/discord";
import { deleteAccount } from "../dashboard/delete-account";
import { preview } from "./preview";
import { resync } from "./staff";
import { reconcile } from "./reconcile";
import { unlink } from "./routes";
import { syncOwner } from "./sync";

let t: ApiTest;
let bot: ReturnType<typeof discord>;
beforeEach(async () => { t = await apiTest(settings, { queue: true }); bot = discord(); });
afterEach(async () => { mock.restore(); await t.database.drop(); });

const ctx = () => ({ ...t.deps, signal: new AbortController().signal });
const removal = async () => (await t.deps.db.select().from(discordRoleRemovals))[0];
const remove = () => work(t, "discordRoles.removeRoles");
async function member() {
  const user = await account(t, "ari@example.com");
  await joined(t, user.id);
  bot.roles().add(ids.member).add("manual");
  return user;
}

it("strips only managed roles on unlink and ignores a member who left the guild", async () => {
  const user = await member();
  await user.mutation(unlink, {});
  await remove();
  expect(bot.roles()).toEqual(new Set(["manual"]));
  expect(await removal()).toBeUndefined();
  await joined(t, user.id);
  await user.mutation(unlink, {});
  bot.responses.push(Response.json({ code: 10007 }, { status: 404 }));
  await remove();
  expect(await removal()).toBeUndefined();
});

it("cleans up after account deletion and honors a 429 before continuing removal", async () => {
  const user = await member();
  const owner = await account(t, "owner@example.com");
  await owner.mutation(deleteAccount, { ownerId: user.id, confirmName: user.id });
  bot.responses.push(Response.json({ retry_after: 3 }, { status: 429 }));
  const before = Date.now();
  await remove();
  const pending = (await removal())!;
  const job = await t.deps.boss!.getJobById("discordRoles.removeRoles", pending.jobId!);
  expect(job!.startAfter.getTime()).toBeGreaterThanOrEqual(before + 3000);
  await reconcile(ctx(), {});
  expect(await t.sent("discordRoles.removeRoles")).toHaveLength(2);
  await remove();
  expect(bot.roles()).toEqual(new Set(["manual"]));
  expect(await removal()).toBeUndefined();
});

it("leaves a failed removal for daily recovery and waits for a malformed map to be fixed", async () => {
  const user = await member();
  t.deps.config.discordRoles = discordRoleMap({ DISCORD_ROLE_IDS: "bad" });
  await user.mutation(unlink, {});
  expect((await removal())?.lastError).toContain("DISCORD_ROLE_IDS");
  await reconcile(ctx(), {});
  expect(await t.sent("discordRoles.removeRoles")).toHaveLength(0);
  t.deps.config.discordRoles = discordRoleMap(settings);
  await reconcile(ctx(), {});
  bot.responses.push(new Response(null, { status: 403 }));
  await remove();
  expect(await removal()).toMatchObject({ attempts: 1, jobId: null, lastError: expect.stringContaining("Manage Roles") });
  await reconcile(ctx(), {});
  await remove();
  expect(await removal()).toBeUndefined();
  expect(bot.roles()).toEqual(new Set(["manual"]));
});

it("syncs a rejoined account instead of stripping it, but removes roles if the new join failed", async () => {
  const user = await member();
  await user.mutation(unlink, {});
  await joined(t, user.id);
  await remove();
  expect(bot.calls).toEqual([]);
  await work(t);
  expect(bot.roles()).toEqual(new Set(["manual", ids.member, ids.verified]));
  await user.mutation(unlink, {});
  await joined(t, user.id, "111", "failed");
  await remove();
  expect(bot.roles()).toEqual(new Set(["manual"]));
});

it("removes again if a sync granted roles during unlink", async () => {
  const user = await member();
  await syncOwner(ctx(), { ownerId: user.id });
  bot.beforeGive.push(async () => {
    await user.mutation(unlink, {});
    await remove();
  });
  await work(t);
  expect(await t.sent("discordRoles.removeRoles")).toHaveLength(2);
  await remove();
  expect(bot.roles()).toEqual(new Set(["manual"]));
});

it("reconciles tied creation times in pages of 20, spaces calls a second apart and recovers a 429", async () => {
  for (let i = 0; i < 22; i++) {
    const user = await account(t, `user${i}@example.com`);
    await joined(t, user.id, String(111 + i), i === 21 ? "pending" : "joined");
  }
  await t.deps.db.update(discordLinks).set({ creationTime: 1 }).where(eq(discordLinks.joinStatus, "joined"));
  await t.deps.boss!.send("discordRoles.reconcile", { trigger: "cron" });
  await work(t, "discordRoles.reconcile");
  const rows = await t.deps.db.$client`select start_after from pgboss.job where name = 'discordRoles.sync' order by start_after`;
  expect(rows).toHaveLength(20);
  expect(rows[19].start_after.getTime() - rows[0].start_after.getTime()).toBeGreaterThanOrEqual(19_000);
  await work(t, "discordRoles.reconcile");
  expect(await t.sent("discordRoles.sync")).toHaveLength(21);
  expect(await t.sent("discordRoles.reconcile")).toHaveLength(2);
  expect(bot.calls).toHaveLength(0);
  bot.responses.push(Response.json({ retry_after: 2 }, { status: 429 }));
  for (let i = 0; i < 22; i++) await work(t);
  expect(bot.calls.filter((call) => call.startsWith("GET"))).toHaveLength(22);
  expect(bot.roles("132").size).toBe(0);
  for (let i = 0; i < 21; i++) expect(bot.roles(String(111 + i))).toEqual(new Set([ids.member, ids.verified]));
});

it("moves a pending daily sync forward on change and skips it entirely without a map", async () => {
  await member();
  await joined(t, (await account(t, "ria@example.com")).id, "222");
  t.deps.config.discordRoles = discordRoleMap({});
  await reconcile(ctx(), {});
  expect(await t.sent("discordRoles.sync")).toEqual([]);
  t.deps.config.discordRoles = discordRoleMap(settings);
  await reconcile(ctx(), {});
  const [first, second] = await t.deps.db.select().from(discordLinks).orderBy(discordLinks.creationTime, discordLinks.id);
  await syncOwner(ctx(), { ownerId: second!.ownerId });
  expect((await link(t, second!.ownerId)).roleJobId).not.toEqual(second!.roleJobId);
  expect((await link(t, first!.ownerId)).roleJobId).toEqual(first!.roleJobId);
  expect((await t.deps.boss!.getJobById("discordRoles.sync", second!.roleJobId!))?.state).toBe("cancelled");
});

it("never grants or previews roles for a stale provider account, even before daily repair", async () => {
  const user = await member();
  const owner = await account(t, "owner@example.com");
  await syncOwner(ctx(), { ownerId: user.id });
  // The old unlink hook was missed and a different Discord account is now on the provider row.
  await t.deps.db.update(authAccount).set({ accountId: "222" }).where(eq(authAccount.userId, user.id));
  await work(t);
  await syncOwner(ctx(), { ownerId: user.id });
  expect(await owner.mutation(resync, { ownerId: user.id })).toMatchObject({ started: false });
  expect(await t.action(preview, { key: "league", roleId: ids.league })).toMatchObject({ checked: 0 });
  expect(await t.sent("discordRoles.sync")).toHaveLength(1);
  expect(bot.calls).toEqual([]);
  await reconcile(ctx(), {});
  expect(await link(t, user.id)).toMatchObject({ discordId: "222", joinStatus: "pending" });
  await remove();
  expect(bot.roles()).toEqual(new Set(["manual"]));
});

it("does not mistake an orphaned link for a rejoin during removal", async () => {
  const user = await member();
  await user.mutation(unlink, {});
  await joined(t, user.id);
  await t.deps.db.delete(authAccount).where(eq(authAccount.userId, user.id));
  await remove();
  expect(bot.roles()).toEqual(new Set(["manual"]));
  expect(await t.sent("discordRoles.sync")).toEqual([]);
});

it("makes no role calls when a queued removal loses its map, retaining only malformed-map work", async () => {
  const user = await member();
  await user.mutation(unlink, {});
  t.deps.config.discordRoles = discordRoleMap({ DISCORD_ROLE_IDS: "broken" });
  await remove();
  expect(await removal()).toMatchObject({ jobId: null, lastError: expect.stringContaining("DISCORD_ROLE_IDS") });
  t.deps.config.discordRoles = discordRoleMap(settings);
  await reconcile(ctx(), {});
  t.deps.config.discordRoles = discordRoleMap({});
  await remove();
  expect(await removal()).toBeUndefined();
  expect(bot.calls).toEqual([]);
});

it("repairs both missed after-commit hooks, including without role IDs", async () => {
  const user = await member();
  await joined(t, (await account(t, "ria@example.com")).id, "222");
  t.deps.config.discordRoles = discordRoleMap({});
  await t.deps.db.delete(discordLinks).where(eq(discordLinks.ownerId, user.id));
  await t.deps.db.delete(authAccount).where(eq(authAccount.userId, "ria"));
  await reconcile(ctx(), {});
  await reconcile(ctx(), {});
  expect(await link(t, "ria")).toBeUndefined();
  expect(await link(t, user.id)).toMatchObject({ discordId: "111", joinStatus: "pending" });
  expect(await t.sent("discord.join")).toHaveLength(1);
  expect(await t.sent("discordRoles.removeRoles")).toHaveLength(0);
  expect(await t.sent("discordRoles.sync")).toHaveLength(0);
  expect(bot.calls).toHaveLength(0);
});
