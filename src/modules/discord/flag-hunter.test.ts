// The Flag Hunter role for who solved the Discord flag task (gdgoc-web#967).
import { afterEach, beforeEach, expect, it, mock } from "bun:test";
import { discordRoleMap } from "../../../packages/shared/src/lib/discord-roles";
import { type Account, account } from "../../../test/accounts";
import { type ApiTest, apiTest } from "../../../test/api";
import { discord, ids, joined, link, settings, work } from "../../../test/discord";
import { setActive } from "../dashboard/manage";
import * as tasks from "../programs/assignments";
import { preview } from "./preview";
import { reconcile } from "./reconcile";
import { syncOwner } from "./sync";

const slug = "join-our-discord-server";
const flag = "GDGOC{halo}";
const values = (name: string) => ({
  title: "Tugas flag", slug: name, description: "Cari flag-nya di server.", noDue: true, dueAt: "",
  flag: { flag, maxPoints: "100", minPoints: "20", decrement: "10" },
});

let t: ApiTest;
let bot: ReturnType<typeof discord>;
let owner: Account, ari: Account;
beforeEach(async () => {
  t = await apiTest(settings, { queue: true });
  bot = discord();
  owner = await account(t, "owner@example.com");
  ari = await account(t, "ari@example.com");
});
afterEach(async () => { mock.restore(); await t.database.drop(); });

const task = (name = slug) => owner.mutation(tasks.create, { values: values(name), publish: true });
const solve = (member: Account, assignmentId: string, answer = flag) => member.mutation(tasks.submitFlag, { assignmentId, flag: answer });
const queued = () => t.sent("discordRoles.syncOwner");
const ctx = () => ({ ...t.deps, signal: new AbortController().signal });
async function sync(ownerId: string) {
  await syncOwner(ctx(), { ownerId });
  await work(t);
  return (await link(t, ownerId)).roles;
}

it("queues one sync for a correct flag and gives the role, and does neither for a wrong flag", async () => {
  await joined(t, ari.id);
  const id = await task();
  expect(await solve(ari, id, "salah")).toMatchObject({ ok: false });
  expect(await queued()).toEqual([]);
  expect(await sync(ari.id)).toEqual(["member", "verified"]);

  expect(await solve(ari, id)).toMatchObject({ ok: true });
  await expect(solve(ari, id)).rejects.toThrow("sudah memecahkan");
  expect(await queued()).toMatchObject([{ ownerId: ari.id }]);
  await work(t, "discordRoles.syncOwner");
  await work(t);
  expect((await link(t, ari.id)).roles).toEqual(["member", "verified", "flag-hunter"]);
  expect(bot.roles()).toContain(ids["flag-hunter"]);
});

it("gives nothing for another flag task, whether or not the Discord task exists", async () => {
  await joined(t, ari.id);
  const other = await task("flag-lain");
  await solve(ari, other);
  expect(await sync(ari.id)).toEqual(["member", "verified"]);
  await task();
  expect(await sync(ari.id)).toEqual(["member", "verified"]);
  expect(await queued()).toEqual([]);
});

it("still finds the task after its slug changes, for earlier and later solves", async () => {
  const budi = await account(t, "budi@example.com");
  await joined(t, ari.id);
  await joined(t, budi.id, "222");
  const id = await task();
  await solve(ari, id);
  expect(await owner.mutation(tasks.update, { id, revision: 0, values: values("gabung-discord") })).toBe("gabung-discord");
  await solve(budi, id);
  expect(await queued()).toMatchObject([{ ownerId: ari.id }, { ownerId: budi.id }]);
  for (const { id: ownerId } of [ari, budi]) expect(await sync(ownerId)).toContain("flag-hunter");
});

it("takes the role from a deactivated solver and gives it back on reactivation", async () => {
  await joined(t, ari.id);
  await solve(ari, await task());
  expect(await sync(ari.id)).toContain("flag-hunter");
  for (const active of [false, true]) {
    await owner.mutation(setActive, { ownerId: ari.id, active });
    expect(await sync(ari.id)).toEqual(active ? ["member", "verified", "flag-hunter"] : []);
    expect(bot.roles().has(ids["flag-hunter"])).toBe(active);
  }
});

it("gives the role in the nightly reconcile to someone who solved the task before linking Discord", async () => {
  await solve(ari, await task());
  await joined(t, ari.id);
  await reconcile(ctx(), {});
  await work(t);
  expect(bot.roles()).toEqual(new Set([ids.member, ids.verified, ids["flag-hunter"]]));
});

it("leaves the role alone in Discord while its key is not in the map", async () => {
  t.deps.config.discordRoles = discordRoleMap({ DISCORD_ROLE_IDS: `member=${ids.member}` });
  const budi = await account(t, "budi@example.com");
  await joined(t, ari.id);
  await joined(t, budi.id, "222");
  await solve(ari, await task());
  bot.roles("222").add(ids["flag-hunter"]);
  expect(await sync(ari.id)).toEqual(["member"]);
  expect(await sync(budi.id)).toEqual(["member"]);
  expect(bot.roles()).toEqual(new Set([ids.member]));
  expect(bot.roles("222")).toEqual(new Set([ids.member, ids["flag-hunter"]]));
});

it("previews who holds the role without having solved the task", async () => {
  t.deps.config.discordRoles = discordRoleMap({});
  const budi = await account(t, "budi@example.com");
  await joined(t, ari.id);
  await joined(t, budi.id, "222");
  await solve(ari, await task());
  for (const user of ["111", "222"]) bot.roles(user).add(ids["flag-hunter"]);
  expect(await t.action(preview, { key: "flag-hunter", roleId: ids["flag-hunter"] }))
    .toEqual({ key: "flag-hunter", checked: 1, wouldLose: [{ discordId: "222", username: "budi" }], unread: [] });
});
