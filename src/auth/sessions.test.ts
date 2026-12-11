import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { serializeSignedCookie } from "better-call";
import { testConfig } from "../../test/config";
import { type TestDatabase, testDatabase } from "../../test/db";
import { createApp } from "../app";
import { write } from "../db/write";
import { authSession, authUser } from "../db/schema/auth";
import { emailsOf, isOwner } from "./accounts";

// Members must stay signed in across the switch: their browser keeps the session cookie Better Auth signed while it ran
// in Convex, and #16 converts the component's rows. With production's secret and the session's token kept, the API
// must accept that cookie as it is.

const site = "https://www.gdgocipb.com";
const secret = "production-secret-that-is-long-enough-for-better-auth";
const memberId = "k57a9x2m4q8w1e3r5t7y9u0i2o4p6a8s";

let t: TestDatabase;
beforeAll(async () => {
  t = await testDatabase();
  // As #16 converts them: the component's ids and token kept, milliseconds turned into timestamps.
  const at = new Date("2026-12-01T00:00:00Z");
  await t.db.insert(authUser).values([
    { id: memberId, name: "Rania Putri", email: "rania@example.com", emailVerified: true, createdAt: at, updatedAt: at },
    { id: "m2", name: "Bima", email: "bima@example.com", emailVerified: true, createdAt: at, updatedAt: at },
  ]);
  await t.db.insert(authSession).values([
    { id: "jh7session0000000000000000000001", token: "converted-session-token", userId: memberId, expiresAt: new Date(Date.now() + 7 * 86_400_000), createdAt: at, updatedAt: at },
    { id: "jh7session0000000000000000000002", token: "expired-session-token", userId: memberId, expiresAt: new Date(Date.now() - 60_000), createdAt: at, updatedAt: at },
  ]);
});
afterAll(() => t.drop());

/** The cookie the member's browser holds: production uses the `__Secure-` names, since the site is https. */
async function browserCookie(token: string) {
  return (await serializeSignedCookie("__Secure-better-auth.session_token", token, secret)).split(";")[0]!;
}

async function sessionWith(cookie: string) {
  const app = createApp({ db: t.db, config: testConfig({ SITE_URL: site, BETTER_AUTH_SECRET: secret }) });
  const response = await app.handle(new Request(`${site}/api/auth/get-session`, { headers: { cookie, "cf-connecting-ip": "203.0.113.7" } }));
  return (await response.json()) as { user: { id: string; email: string } } | null;
}

describe("a session converted from Convex", () => {
  it("stays signed in with the cookie the browser already holds", async () => {
    const session = await sessionWith(await browserCookie("converted-session-token"));
    expect(session?.user).toMatchObject({ id: memberId, email: "rania@example.com" });
  });

  it("is signed out once it expires, or when the cookie wasn't signed with production's secret", async () => {
    expect(await sessionWith(await browserCookie("expired-session-token"))).toBeNull();
    const forged = (await serializeSignedCookie("__Secure-better-auth.session_token", "converted-session-token", "another-secret-that-is-long-enough")).split(";")[0]!;
    expect(await sessionWith(forged)).toBeNull();
  });
});

describe("account helpers", () => {
  it("reads many accounts' emails in one query, each id once", async () => {
    const emails = await write(t.db, (tx) => emailsOf(tx, [memberId, "m2", memberId, "gone"]));
    expect(Object.fromEntries(emails)).toEqual({ [memberId]: "rania@example.com", m2: "bima@example.com" });
    expect(await write(t.db, (tx) => emailsOf(tx, []))).toEqual(new Map());
  });

  it("makes an owner only of a verified email on the list", () => {
    const owners = ["ketua@example.com"];
    expect(isOwner("Ketua@Example.com", true, owners)).toBe(true);
    expect(isOwner("ketua@example.com", false, owners)).toBe(false);
    expect(isOwner("anggota@example.com", true, owners)).toBe(false);
  });
});
