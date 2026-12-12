import { afterEach, beforeEach, expect, it, mock, setSystemTime, spyOn } from "bun:test";
import { serializeSignedCookie } from "better-call";
import { eq } from "drizzle-orm";
import { account } from "../../../test/accounts";
import { type ApiTest, apiTest } from "../../../test/api";
import { createApp } from "../../app";
import { createAuth } from "../../auth/server";
import { authAccount } from "../../db/schema/auth";
import { discordLinks, discordLinkTries } from "../../db/schema/discord";
import { accountDeletions, memberProfiles } from "../../db/schema/members";
import { deleteAccount } from "../dashboard/delete-account";
import { member } from "../dashboard/member";
import { members } from "../dashboard/members";
import { retryDelays } from "./api";
import { join } from "./join";
import { discordLinking, linkProblem, startLink } from "./linking";
import { mine, retryJoin, unlink } from "./routes";

// convex/discord.test.ts. Every join consumes the job the previous step wrote to pg-boss.
const guild = "900000000000000001";
const settings = { DISCORD_CLIENT_ID: "client", DISCORD_CLIENT_SECRET: "secret", DISCORD_BOT_TOKEN: "bot-token", DISCORD_GUILD_ID: guild, APPRECIATION_ADMIN_EMAILS: "owner@example.com" };
let t: ApiTest;
const now = Date.now();
beforeEach(async () => { setSystemTime(now); t = await apiTest(settings, { queue: true }); });
afterEach(async () => { mock.restore(); setSystemTime(); await t.database.drop(); });

const auth = () => createAuth(t.deps.db, t.deps.config, discordLinking(t.deps));
const accounts = async (userId: string) => (await t.deps.db.select().from(authAccount).where(eq(authAccount.userId, userId))).map((row) => row.providerId).sort();
const linkRow = async (ownerId: string) => (await t.deps.db.select().from(discordLinks).where(eq(discordLinks.ownerId, ownerId)))[0];

async function link(userId: string, accountId = "111") {
  return (await auth().$context).internalAdapter.linkAccount({ userId, providerId: "discord", accountId, accessToken: `token-${accountId}` });
}
async function run(index = 0) {
  const job = (await t.sent("discord.join"))[index];
  expect(job).toBeDefined();
  await join({ ...t.deps, signal: new AbortController().signal }, job);
}

function mockDiscord(joins: Response[], id = "111") {
  const puts: RequestInit[] = [];
  spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init: RequestInit = {}) => {
    if (String(input).endsWith("/users/@me")) return Response.json({ id, username: "temanuji" });
    puts.push(init);
    return joins.shift() ?? new Response(null, { status: 503 });
  }) as typeof fetch);
  return puts;
}

it("needs all four settings and allows accounts still in onboarding", async () => {
  const user = await account(t, "anggota@example.com", { onboarded: false });
  expect(await t.query(mine, {})).toBeNull();
  expect(await user.query(mine, {})).toEqual({ configured: true, serverUrl: `https://discord.com/channels/${guild}`, leagueRoles: false, link: null });
  expect(await t.query(linkProblem, { userId: user.id })).toBeNull();
  t.deps.config.discord = null;
  expect(await user.query(mine, {})).toEqual({ configured: false, serverUrl: null, leagueRoles: false, link: null });
  expect(await t.query(linkProblem, { userId: user.id })).toMatch(/belum disiapkan/);
});

it("records a Better Auth link once, even on repeated callbacks, and refuses either duplicate", async () => {
  const user = await account(t, "anggota@example.com", { onboarded: false });
  const other = await account(t, "lain@example.com");
  const handlers = discordLinking(t.deps).handlers;
  await link(user.id);
  await handlers.linked({ userId: user.id, accountId: "111" });
  expect(await user.query(mine, {})).toMatchObject({ link: { username: null, linkedAt: now, joinStatus: "pending", lastError: null } });
  expect(await handlers.refusal({ userId: other.id, accountId: "111" })).toContain("akun member lain");
  expect(await handlers.refusal({ userId: user.id, accountId: "222" })).toContain("Putuskan dulu");
  expect(await t.deps.db.$count(discordLinks)).toBe(1);
  expect(await t.sent("discord.join")).toHaveLength(1);
});

it("enforces one Discord account per user even when two callbacks pass the check together", async () => {
  const user = await account(t, "anggota@example.com");
  await Promise.allSettled([link(user.id, "111"), link(user.id, "222")]);
  expect(await accounts(user.id)).toEqual(["discord"]);
  expect(await t.deps.db.$count(discordLinks)).toBe(1);
});

it("refuses deactivated users before consuming a link try", async () => {
  const { id: userId } = await account(t, "nonaktif@example.com");
  await t.deps.db.update(memberProfiles).set({ deactivatedAt: now });
  expect(await t.query(linkProblem, { userId })).toContain("dinonaktifkan");
  expect(await t.mutation(startLink, { userId })).toContain("dinonaktifkan");
  expect(await t.deps.db.$count(discordLinkTries)).toBe(0);
});

it("gives each account five tries and refills one every 12 seconds on /link-social", async () => {
  const user = await account(t, "anggota@example.com"), other = await account(t, "lain@example.com");
  const start = (userId: string) => t.mutation(startLink, { userId });
  for (let i = 0; i < 5; i++) expect(await start(user.id)).toBeNull();
  expect(await start(user.id)).toEqual({ retryAfterMs: 12_000 });
  expect(await start(other.id)).toBeNull();
  const app = createApp(t.deps);
  const cookie = (await serializeSignedCookie("better-auth.session_token", "t-anggota", t.deps.config.betterAuthSecret)).split(";")[0];
  const response = await app.handle(new Request(`${t.deps.config.siteUrl}/api/auth/link-social`, {
    method: "POST", headers: { cookie, origin: t.deps.config.siteUrl, "content-type": "application/json" }, body: JSON.stringify({ provider: "discord" }),
  }));
  expect(response.status).toBe(429);
  expect(response.headers.get("retry-after")).toBe("12");
  setSystemTime(now + 6000);
  expect(await start(user.id)).toEqual({ retryAfterMs: 6000 });
  setSystemTime(now + 12000);
  expect(await start(user.id)).toBeNull();
  expect(await start(user.id)).toEqual({ retryAfterMs: 12000 });
  expect(await t.deps.db.$count(discordLinkTries)).toBe(2);
});

it("unlinks on either path, keeps Google and ignores joins and callbacks for a removed link", async () => {
  const user = await account(t, "anggota@example.com");
  const adapter = (await auth().$context).internalAdapter;
  await adapter.linkAccount({ userId: user.id, providerId: "google", accountId: "g" });
  await link(user.id);
  await user.mutation(unlink, {});
  await discordLinking(t.deps).handlers.linked({ userId: user.id, accountId: "111" });
  await run();
  expect(await accounts(user.id)).toEqual(["google"]);
  expect(await user.query(mine, {})).toMatchObject({ link: null });
  await expect(t.mutation(unlink, {})).rejects.toThrow("Masuk kembali");
  const linked = await link(user.id);
  await adapter.deleteAccount(linked.id);
  expect(await linkRow(user.id)).toBeUndefined();
});

it("does not add someone who unlinks while Discord identifies their account", async () => {
  const user = await account(t, "anggota@example.com");
  await link(user.id);
  const calls: string[] = [];
  spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
    calls.push(new URL(String(input)).pathname);
    await user.mutation(unlink, {});
    return Response.json({ id: "111", username: "temanuji" });
  }) as typeof fetch);
  await run();
  expect(calls).toEqual(["/api/v10/users/@me"]);
  expect(await linkRow(user.id)).toBeUndefined();
});

it("deletes the link and both provider accounts with the user and keeps the counts", async () => {
  const owner = await account(t, "owner@example.com"), user = await account(t, "anggota@example.com");
  await (await auth().$context).internalAdapter.linkAccount({ userId: user.id, providerId: "google", accountId: "g" });
  await link(user.id);
  await owner.mutation(deleteAccount, { ownerId: user.id, confirmName: "anggota" });
  expect(await t.deps.db.select().from(accountDeletions)).toMatchObject([{ counts: { discordLinks: 1, accounts: 2 } }]);
  expect(await linkRow(user.id)).toBeUndefined();
});

it("joins with the member and bot tokens and shows staff the username and status without IDs", async () => {
  const owner = await account(t, "owner@example.com"), user = await account(t, "anggota@example.com");
  const puts = mockDiscord([Response.json({}, { status: 201 })]);
  await link(user.id);
  await run();
  expect(puts).toMatchObject([{ method: "PUT", headers: { authorization: "Bot bot-token" }, body: '{"access_token":"token-111"}' }]);
  expect(await user.query(mine, {})).toMatchObject({ link: { username: "temanuji", joinStatus: "joined", lastSyncedAt: now, lastError: null } });
  expect((await owner.query(member, { ownerId: user.id }))?.discord).toEqual({
    username: "temanuji", linkedAt: now, joinStatus: "joined", lastError: null, roles: null, rolesSyncedAt: null, roleError: null,
  });
  const page = await owner.query(members, { search: "", filters: {}, page: 1, pageSize: 25 });
  expect(page.rows.map((row) => row.discord?.username ?? null).sort()).toEqual([null, "temanuji"]);
});

it("waits for a 429 retry, ignores redelivery and accepts a member already in the server", async () => {
  const puts = mockDiscord([Response.json({ retry_after: 2.5 }, { status: 429 }), new Response(null, { status: 204 })]);
  const user = await account(t, "anggota@example.com");
  await link(user.id);
  await run();
  await run();
  expect(puts).toHaveLength(1);
  const [retry] = await t.deps.db.$client`select start_after from pgboss.job where name = 'discord.join' and data->>'attempt' = '1'`;
  expect(+retry.start_after).toBe(now + 2500);
  expect(await linkRow(user.id)).toMatchObject({ joinStatus: "pending", lastError: expect.stringContaining("sibuk") });
  setSystemTime(now + 2500);
  await run(1);
  expect(await linkRow(user.id)).toMatchObject({ joinStatus: "joined", attempts: 2, lastError: null });
  expect(await t.sent("discordRoles.syncOwner")).toHaveLength(0);
});

it("bounds retries after service failures", async () => {
  const puts = mockDiscord([]);
  const user = await account(t, "anggota@example.com");
  await link(user.id);
  await run();
  for (const [i, delay] of retryDelays.entries()) {
    expect(await linkRow(user.id)).toMatchObject({ joinStatus: "pending", lastError: expect.stringContaining("sibuk") });
    setSystemTime(Date.now() + delay);
    await run(i + 1);
  }
  expect(puts).toHaveLength(retryDelays.length + 1);
  expect(await linkRow(user.id)).toMatchObject({ joinStatus: "failed", lastError: expect.stringContaining("bermasalah") });
});

it("keeps an actionable refusal and lets the member retry a failed join only", async () => {
  const puts = mockDiscord([new Response(null, { status: 403 }), Response.json({ code: 30001 }, { status: 400 }), new Response(null, { status: 204 })]);
  const user = await account(t, "anggota@example.com");
  await link(user.id);
  await run();
  expect(await linkRow(user.id)).toMatchObject({ lastError: expect.stringContaining("belum punya izin") });
  await user.mutation(retryJoin, {});
  await run(1);
  expect(await linkRow(user.id)).toMatchObject({ lastError: expect.stringContaining("100 server") });
  await user.mutation(retryJoin, {});
  await run(2);
  expect(await linkRow(user.id)).toMatchObject({ joinStatus: "joined", attempts: 3 });
  await user.mutation(retryJoin, {});
  expect(await t.sent("discord.join")).toHaveLength(3);
  expect(puts).toHaveLength(3);
});

it("stops when deactivated, missing a valid token, or presented a different Discord account", async () => {
  const puts = mockDiscord([], "222");
  const user = await account(t, "anggota@example.com"), other = await account(t, "lain@example.com"), third = await account(t, "lagi@example.com");
  await link(user.id);
  await link(other.id, "222");
  await link(third.id, "333");
  await t.deps.db.update(memberProfiles).set({ deactivatedAt: now }).where(eq(memberProfiles.ownerId, user.id));
  await t.deps.db.update(authAccount).set({ accessToken: "deadbeef" }).where(eq(authAccount.userId, other.id));
  for (let i = 0; i < 3; i++) await run(i);
  expect(await linkRow(user.id)).toMatchObject({ lastError: expect.stringContaining("dinonaktifkan") });
  expect(await linkRow(other.id)).toMatchObject({ lastError: expect.stringContaining("Izin Discord sudah tidak berlaku") });
  expect(await linkRow(third.id)).toMatchObject({ lastError: expect.stringContaining("milik akun lain") });
  expect(puts).toEqual([]);
});
