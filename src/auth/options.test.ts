import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { betterAuth } from "better-auth/minimal";
import { CLIENT_IP_HEADER } from "../../packages/shared/src/lib/client-ip";
import { type TestDatabase, testDatabase } from "../../test/db";
import { authRateLimit, authSchema, authSession } from "../db/schema/auth";
import { ACCOUNT_PATHS, HEALTH_CHECKS, ipAddressOptions, networkOptions, rateLimit, SESSION_READS, SIGN_IN_PATHS, sessionCache } from "./options";

// Ported from gdgoc-web convex/auth.test.ts, case by case, on Postgres instead of Better Auth's memory adapter. Email
// sign-in stands in for a path that stays limited; Google has made-up credentials, so starting a sign-in only builds
// its URL.

const base = "http://localhost:3104";
const room = "203.0.113.7";

let t: TestDatabase;
beforeAll(async () => {
  t = await testDatabase();
});
afterAll(() => t.drop());
beforeEach(async () => {
  for (const table of Object.values(authSchema)) await t.db.delete(table);
});

function setup() {
  return betterAuth({
    baseURL: base, secret: "test-secret-that-is-long-enough-for-better-auth",
    database: drizzleAdapter(t.db, { provider: "pg", schema: authSchema, transaction: true }),
    emailAndPassword: { enabled: true }, socialProviders: { google: { clientId: "client-id-uji", clientSecret: "client-secret-uji" } },
    rateLimit, session: sessionCache, advanced: { ipAddress: ipAddressOptions },
  });
}
type Auth = ReturnType<typeof setup>;

const post = (auth: Auth, path: string, body: Record<string, unknown>, ip = room) => auth.handler(new Request(`${base}/api/auth${path}`, {
  method: "POST", headers: { "content-type": "application/json", origin: base, [CLIENT_IP_HEADER]: ip }, body: JSON.stringify(body),
}));
const signIn = (auth: Auth, ip = room) => post(auth, "/sign-in/email", { email: "teman@example.com", password: "kata-sandi-uji-123" }, ip);
const counted = () => t.db.select().from(authRateLimit);

describe("one login across hosts", () => {
  const siteUrl = "https://www.example.com", advanced = { ipAddress: ipAddressOptions };

  it("trusts the league and shares cookies on the parent domain only when configured", () => {
    expect(networkOptions({ siteUrl })).toEqual({ trustedOrigins: [siteUrl], advanced });
    expect(networkOptions({ siteUrl, leagueUrl: "https://league.example.com", cookieDomain: "example.com" })).toEqual({
      trustedOrigins: [siteUrl, "https://league.example.com"],
      advanced: { crossSubDomainCookies: { enabled: true, domain: "example.com" }, ...advanced },
    });
  });
});

describe("auth rate limit", () => {
  it("leaves the session check out of the database limit; the Convex token reads went with Convex", () => {
    expect(SESSION_READS).toEqual(["/get-session"]);
    for (const path of SESSION_READS) expect(rateLimit.customRules[path]).toBe(false);
    expect(rateLimit).toMatchObject({ enabled: true, storage: "database", window: 60, max: 60 });
  });

  it.each([
    { name: "every session check", path: "/get-session", status: 200 },
    { name: "the health check (gdgoc-web #472)", path: "/ok", status: 200 },
    { name: "Google's return", path: "/callback/google?error=access_denied", status: 302 },
  ])("answers $name without counting it, past 60 a minute", async ({ path, status }) => {
    const auth = setup();
    const statuses: number[] = [];
    for (let i = 0; i < 70; i++) statuses.push((await auth.handler(new Request(`${base}/api/auth${path}`, { headers: { [CLIENT_IP_HEADER]: room } }))).status);
    expect(statuses.every((answer) => answer === status)).toBe(true);
    expect(await counted()).toEqual([]);
  });

  it("leaves the session read, Google sign-in, the paths a room calls together and the health check out of the limit, and nothing else", () => {
    expect(SIGN_IN_PATHS).toEqual(["/sign-in/social", "/callback/google"]);
    expect(ACCOUNT_PATHS).toEqual(["/link-social", "/callback/discord", "/sign-out"]);
    for (const path of [...SIGN_IN_PATHS, ...ACCOUNT_PATHS]) expect(rateLimit.customRules[path]).toBe(false);
    expect(Object.keys(rateLimit.customRules).sort()).toEqual([...SESSION_READS, ...SIGN_IN_PATHS, ...ACCOUNT_PATHS, ...HEALTH_CHECKS].sort());
  });

  it("answers a whole room on one IP starting a Discord link, coming back from Discord and signing out at once, without counting any (gdgoc-web #329)", async () => {
    const auth = setup();
    const many = <R>(make: () => Promise<R>) => Promise.all(Array.from({ length: 80 }, make));
    const links = await many(() => post(auth, "/link-social", { provider: "discord", callbackURL: "/dashboard/profil" }));
    const returns = await many(() => auth.handler(new Request(`${base}/api/auth/callback/discord?error=access_denied`, { headers: { [CLIENT_IP_HEADER]: room } })));
    const signOuts = await many(() => post(auth, "/sign-out", {}));
    const refused = [...links, ...returns, ...signOuts].map((response) => response.status).filter((status) => status === 429 || status >= 500);
    expect(refused).toEqual([]);
    expect(await counted()).toEqual([]);
  });

  it("starts a Google sign-in for a whole room on one IP at once, without counting any of them", async () => {
    const auth = setup();
    const responses = await Promise.all(Array.from({ length: 120 }, () => post(auth, "/sign-in/social", { provider: "google", callbackURL: "/dashboard" })));
    expect(responses.map((response) => response.status).filter((status) => status !== 200)).toEqual([]);
    const urls = await Promise.all(responses.map(async (response) => ((await response.json()) as { url: string }).url));
    expect(urls.every((url) => url.startsWith("https://accounts.google.com/"))).toBe(true);
    expect(await counted()).toEqual([]);
  });

  it("still limits other sign-in paths per IP, counting them in the database", async () => {
    const auth = setup();
    await auth.api.signUpEmail({ body: { email: "teman@example.com", password: "kata-sandi-uji-123", name: "Teman Uji" } });
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await signIn(auth)).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
    expect(await counted()).toHaveLength(1);
    expect((await signIn(auth, "203.0.113.8")).status).toBe(200);
  });

  it("still limits Better Auth's own unlink to 60 a minute per IP, which the site doesn't use", async () => {
    const auth = setup();
    const statuses: number[] = [];
    for (let i = 0; i < 61; i++) statuses.push((await post(auth, "/unlink-account", { providerId: "discord" })).status);
    expect(statuses.slice(0, 60)).not.toContain(429);
    expect(statuses[60]).toBe(429);
    expect(await counted()).toHaveLength(1);
    expect((await post(auth, "/unlink-account", {}, "203.0.113.8")).status).not.toBe(429);
  });
});

const cookieOf = (headers: Headers) => headers.getSetCookie().map((cookie) => cookie.split(";")[0]).filter((pair) => !pair!.endsWith("=")).join("; ");
const sessionOf = async (auth: Auth, cookie: string) =>
  (await (await auth.handler(new Request(`${base}/api/auth/get-session`, { headers: { cookie } }))).json()) as { user: { email: string } } | null;

describe("session cookie cache", () => {
  afterEach(() => setSystemTime());

  it("answers session checks from the signed cookie for five minutes, then from the database again", async () => {
    const start = Date.now();
    setSystemTime(start);
    const auth = setup();
    const { headers } = await auth.api.signUpEmail({ body: { email: "teman@example.com", password: "kata-sandi-uji-123", name: "Teman Uji" }, returnHeaders: true });
    const cookie = cookieOf(headers);
    expect(cookie).toContain("better-auth.session_data=");

    await t.db.delete(authSession); // revoked elsewhere: the cookie still answers until it is five minutes old
    expect((await sessionOf(auth, cookie))?.user.email).toBe("teman@example.com");
    setSystemTime(start + 5 * 60_000 + 1_000);
    expect(await sessionOf(auth, cookie)).toBeNull();
  });
});
