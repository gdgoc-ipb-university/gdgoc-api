import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { betterAuth } from "better-auth/minimal";
import { eq } from "drizzle-orm";
import { testConfig } from "../../test/config";
import { type TestDatabase, testDatabase } from "../../test/db";
import { authAccount, authSchema, authUser, authVerification } from "../db/schema/auth";
import { type DiscordAccountHandlers, type DiscordLinkCheck, discordAccountHooks, discordAuthOptions } from "./discord";
import { createAuth } from "./server";

// Ported from gdgoc-web convex/discordAuth.test.ts, case by case, on Postgres; then the account hooks that replace
// Convex's triggers. Email sign-up stands in for Google.

const base = "http://localhost:3104";

let t: TestDatabase;
beforeAll(async () => {
  t = await testDatabase();
});
afterAll(() => t.drop());
beforeEach(async () => {
  for (const table of Object.values(authSchema)) await t.db.delete(table);
});
afterEach(() => mock.restore());

const noHandlers: DiscordAccountHandlers = { refusal: async () => null, linked: async () => {}, unlinked: async () => {} };

function setup(check: DiscordLinkCheck = async () => null, handlers: DiscordAccountHandlers = noHandlers) {
  const discord = discordAuthOptions({ clientId: "discord-client", clientSecret: "discord-secret" }, check);
  return betterAuth({
    baseURL: base, secret: "test-secret-that-is-long-enough-for-better-auth",
    database: drizzleAdapter(t.db, { provider: "pg", schema: authSchema, transaction: true }),
    emailAndPassword: { enabled: true },
    socialProviders: { google: { clientId: "google-client", clientSecret: "google-secret" }, ...discord.socialProviders },
    account: { encryptOAuthTokens: true, accountLinking: discord.accountLinking },
    hooks: { before: discord.before },
    databaseHooks: discordAccountHooks(handlers),
    rateLimit: { enabled: false },
  });
}
type Auth = ReturnType<typeof setup>;

const cookieOf = (headers: Headers) => headers.getSetCookie().map((cookie) => cookie.split(";")[0]).join("; ");

async function member(auth: Auth, email: string) {
  const { headers } = await auth.api.signUpEmail({ body: { email, password: "kata-sandi-uji-123", name: "Teman Uji" }, returnHeaders: true });
  return new Headers({ cookie: cookieOf(headers), origin: base });
}

/** Discord's token and profile endpoints, answering for one Discord account that has an email. */
function discordAnswers(id: string) {
  return spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://discord.com/api/oauth2/token")) return Response.json({ access_token: `token-${id}`, token_type: "Bearer", expires_in: 604800, refresh_token: `refresh-${id}`, scope: "identify guilds.join" });
    if (decodeURIComponent(url) === "https://discord.com/api/users/@me") return Response.json({ id, username: "temanuji", global_name: "Teman", avatar: null, discriminator: "0", email: "teman@example.com", verified: true });
    return new Response("not found", { status: 404 });
  }) as typeof fetch);
}

async function callback(auth: Auth, authorizeUrl: string, cookie: string) {
  const state = new URL(authorizeUrl).searchParams.get("state");
  return auth.handler(new Request(`${base}/api/auth/callback/discord?code=kode&state=${state}`, { headers: { cookie } }));
}

async function startLink(auth: Auth, headers: Headers) {
  const { headers: set, response } = await auth.api.linkSocialAccount({
    body: { provider: "discord", callbackURL: "/dashboard/profil?discord=terhubung", errorCallbackURL: "/dashboard/profil?discord=gagal" },
    headers, returnHeaders: true,
  });
  return { url: response.url, cookie: [headers.get("cookie"), cookieOf(set)].filter(Boolean).join("; ") };
}

const discordAccounts = () => t.db.select().from(authAccount).where(eq(authAccount.providerId, "discord"));

describe("Discord in Better Auth", () => {
  it("links a signed-in account with only identify and guilds.join, leaving its name and email alone", async () => {
    const auth = setup();
    const link = await startLink(auth, await member(auth, "anggota@example.com"));
    const authorize = new URL(link.url);
    expect(authorize.origin + authorize.pathname).toBe("https://discord.com/api/oauth2/authorize");
    expect(authorize.searchParams.get("scope")).toBe("identify guilds.join");
    expect(authorize.searchParams.get("redirect_uri")).toBe(`${base}/api/auth/callback/discord`);

    discordAnswers("111");
    const response = await callback(auth, link.url, link.cookie);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/dashboard/profil?discord=terhubung");
    const [user] = await t.db.select().from(authUser);
    expect(await discordAccounts()).toEqual([expect.objectContaining({ userId: user!.id, accountId: "111" })]);
    expect(user).toMatchObject({ email: "anggota@example.com", name: "Teman Uji" });
  });

  it("refuses a Discord account another member already linked, with a code the page explains", async () => {
    const auth = setup();
    const first = await startLink(auth, await member(auth, "pertama@example.com"));
    discordAnswers("222");
    await callback(auth, first.url, first.cookie);
    const second = await startLink(auth, await member(auth, "kedua@example.com"));
    const response = await callback(auth, second.url, second.cookie);
    expect(response.headers.get("location")).toBe("/dashboard/profil?discord=gagal&error=account_already_linked_to_different_user");
    expect(await discordAccounts()).toHaveLength(1);
  });

  it("asks the site before linking and takes no extra scopes", async () => {
    const check = mock(async () => "Akun ini sedang dinonaktifkan.");
    const auth = setup(check);
    const headers = await member(auth, "nonaktif@example.com");
    await expect(auth.api.linkSocialAccount({ body: { provider: "discord", callbackURL: "/dashboard/profil" }, headers })).rejects.toMatchObject({ body: { message: "Akun ini sedang dinonaktifkan." } });
    expect(check).toHaveBeenCalledTimes(1);
    await expect(auth.api.linkSocialAccount({ body: { provider: "discord", callbackURL: "/dashboard/profil", scopes: ["email"] }, headers })).rejects.toMatchObject({ body: { code: "DISCORD_LINK_SCOPES" } });
  });

  it("answers 429 with the wait when the account started linking too often (gdgoc-web #329)", async () => {
    const auth = setup(async () => ({ retryAfterMs: 11_200 }));
    const headers = await member(auth, "sering@example.com");
    const response = await auth.handler(new Request(`${base}/api/auth/link-social`, {
      method: "POST", headers: { cookie: headers.get("cookie")!, origin: base, "content-type": "application/json" },
      body: JSON.stringify({ provider: "discord", callbackURL: "/dashboard/profil" }),
    }));
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("12");
    expect(await response.json()).toMatchObject({ code: "DISCORD_LINK_BUSY", retryAfter: 12, message: "Terlalu sering mencoba menghubungkan Discord. Coba lagi dalam 12 detik." });
  });

  it("links nothing but Discord, so no provider skips the account's limit (gdgoc-web #329)", async () => {
    const check = mock(async () => null);
    const auth = setup(check);
    const headers = await member(auth, "satu@example.com");
    const statuses = await Promise.all(["google", "github", "Discord"].flatMap((provider) => Array.from({ length: 10 }, () => auth.handler(new Request(`${base}/api/auth/link-social`, {
      method: "POST", headers: { cookie: headers.get("cookie")!, origin: base, "content-type": "application/json" },
      body: JSON.stringify({ provider, callbackURL: "/dashboard/profil" }),
    })).then(async (response) => [response.status, ((await response.json()) as { code?: string }).code]))));
    expect(new Set(statuses.map(String))).toEqual(new Set(["403,LINK_PROVIDER_REFUSED"]));
    expect(await t.db.select().from(authVerification)).toEqual([]);
    expect(check).not.toHaveBeenCalled();
    await expect(auth.api.linkSocialAccount({ body: { provider: "google", callbackURL: "/", idToken: { token: "x" } }, headers })).rejects.toMatchObject({ body: { code: "LINK_PROVIDER_REFUSED" } });
  });

  it("never signs anyone in or creates an account through Discord", async () => {
    const auth = setup();
    const link = await startLink(auth, await member(auth, "teman@example.com"));
    discordAnswers("333");
    await callback(auth, link.url, link.cookie);
    const counts = async () => ({ users: (await t.db.select().from(authUser)).length, accounts: (await t.db.select().from(authAccount)).length });
    const before = await counts();

    // Lock 1: the sign-in endpoint refuses Discord, over HTTP and on the server.
    await expect(auth.api.signInSocial({ body: { provider: "discord", callbackURL: "/" } })).rejects.toMatchObject({ statusCode: 403 });
    const refused = await auth.handler(new Request(`${base}/api/auth/sign-in/social`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ provider: "discord", callbackURL: "/" }) }));
    expect(refused.status).toBe(403);

    // Lock 2: a sign-in state replayed on Discord's callback, for the Discord account that is linked and whose Discord
    // email matches a member, stops before any account is looked up, so nobody is signed in or created.
    const { headers: set, response } = await auth.api.signInSocial({ body: { provider: "google", callbackURL: "/", errorCallbackURL: "/masuk-gagal" }, returnHeaders: true });
    const forged = await callback(auth, response.url!, cookieOf(set));
    expect(forged.status).toBe(302);
    expect(forged.headers.get("location")).toBe("/masuk-gagal?error=email_not_found");
    expect(forged.headers.getSetCookie().some((cookie) => cookie.includes("session_token=") && !cookie.includes("Max-Age=0"))).toBe(false);
    expect(await counts()).toEqual(before);

    // Lock 3: sign-up is off for the provider.
    expect(discordAuthOptions({ clientId: "a", clientSecret: "b" }, async () => null).socialProviders.discord).toMatchObject({ disableSignUp: true, disableDefaultScope: true });
  });

  it("leaves Discord out of Better Auth until it is set up, and until the Discord module provides its handlers", () => {
    expect(discordAuthOptions(null, async () => null).socialProviders).toEqual({});
    const discordEnv = { DISCORD_CLIENT_ID: "c", DISCORD_CLIENT_SECRET: "s", DISCORD_BOT_TOKEN: "b", DISCORD_GUILD_ID: "g" };
    expect(createAuth(t.db, testConfig(discordEnv)).options.socialProviders).toEqual({});
    expect(createAuth(t.db, testConfig(discordEnv), { check: async () => null, handlers: noHandlers }).options.socialProviders)
      .toHaveProperty("discord");
  });
});

describe("the account hooks that replace Convex's triggers", () => {
  it("stops a link the Discord module refuses, sends the member back to the page, and leaves no account", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const handlers = { ...noHandlers, refusal: mock(async () => "Akunmu sudah terhubung ke akun Discord lain.") };
    const auth = setup(async () => null, handlers);
    const link = await startLink(auth, await member(auth, "ganda@example.com"));
    discordAnswers("444");
    const response = await callback(auth, link.url, link.cookie);
    expect(response.headers.get("location")).toBe("/dashboard/profil?discord=gagal&error=unable_to_link_account");
    expect(handlers.refusal).toHaveBeenCalledWith(expect.objectContaining({ accountId: "444" }));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Akunmu sudah terhubung ke akun Discord lain."));
    expect(await discordAccounts()).toEqual([]);
  });

  it("tells the Discord module once the link has committed, and once its removal has", async () => {
    const seen: string[] = [];
    const handlers: DiscordAccountHandlers = {
      refusal: async () => null,
      linked: async ({ accountId }) => {
        // Committed already: the account is in the table, read outside Better Auth's write.
        seen.push(`linked ${accountId}, rows ${(await discordAccounts()).length}`);
      },
      unlinked: async ({ accountId }) => {
        seen.push(`unlinked ${accountId}, rows ${(await discordAccounts()).length}`);
      },
    };
    const auth = setup(async () => null, handlers);
    const link = await startLink(auth, await member(auth, "rania@example.com"));
    discordAnswers("555");
    await callback(auth, link.url, link.cookie);
    const [account] = await discordAccounts();
    await (await auth.$context).internalAdapter.deleteAccount(account!.id);
    expect(seen).toEqual(["linked 555, rows 1", "unlinked 555, rows 0"]);
  });

  it("keeps one account when two members link the same Discord account at once", async () => {
    const auth = setup();
    const context = await auth.$context;
    const users = await Promise.all(["a@example.com", "b@example.com"].map((email) => auth.api.signUpEmail({ body: { email, password: "kata-sandi-uji-123", name: "Uji" } })));
    const results = await Promise.allSettled(users.map(({ user }) => context.internalAdapter.linkAccount({ userId: user.id, providerId: "discord", accountId: "666" })));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await discordAccounts()).toHaveLength(1);
  });

  it("logs a failure after the commit instead of breaking the member's response", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    const auth = setup(async () => null, { ...noHandlers, linked: async () => { throw new Error("Discord is down"); } });
    const link = await startLink(auth, await member(auth, "tenang@example.com"));
    discordAnswers("777");
    const response = await callback(auth, link.url, link.cookie);
    expect(response.headers.get("location")).toBe("/dashboard/profil?discord=terhubung");
    expect(await discordAccounts()).toHaveLength(1);
    expect(error).toHaveBeenCalled();
  });
});
