import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { serializeSignedCookie } from "better-call";
import { eq } from "drizzle-orm";
import { testConfig } from "../../test/config";
import { type TestDatabase, testDatabase } from "../../test/db";
import { delta } from "../../tools/apply-delta";
import { convert } from "../../tools/convert";
import { component, type Snapshot } from "../../tools/migration/archive";
import { doc, fixtures } from "../../tools/migration/fixture";
import { uploader } from "../../tools/migration/storage";
import { type App, createApp } from "../app";
import { authSession } from "../db/schema/auth";
import { write } from "../db/write";
import { emailsOf, isOwner } from "./accounts";

// Members must stay signed in across the switch: their browser keeps the session cookie Better Auth signed while it ran
// in Convex, and #16 converts the component's rows. With production's secret and the session's token kept, the API
// must accept that cookie as it is.

const site = "https://www.gdgocipb.com";
const secret = "production-secret-that-is-long-enough-for-better-auth";
const memberId = "k57a9x2m4q8w1e3r5t7y9u0i2o4p6a8s";

let t: TestDatabase, base: Snapshot, next: Snapshot;
let dropFixtures: () => Promise<void>;
let app: App;
const save = uploader({}); // No objects in either snapshot; unexpected storage references must fail.
const current = "converted-session-token", added = "new-session-token";
let currentCookie: string, addedCookie: string;
const now = Date.now();
const dates = { createdAt: now - 86_400_000, updatedAt: now - 86_400_000 };
const session = (id: string, token: string, userId = memberId, expiresAt = now + 7 * 86_400_000) =>
  doc(id, { token, userId, expiresAt, ...dates });
const originalSession = session("jh7session0000000000000000000001", current);
const extra = session("jh7session0000000000000000000002", added, "m2");
const expiredToken = (route: string) => `expired-${route}-token`;
const sessions = [
  originalSession,
  ...["get-session", "profile", "saveStep"].map((route) => session(`expired-${route}`, expiredToken(route), memberId, now - 60_000)),
];
const tables = {
  [component + "user"]: [
    doc(memberId, { name: "Rania Putri", email: "rania@example.com", emailVerified: true, ...dates }),
    doc("m2", { name: "Bima", email: "bima@example.com", emailVerified: true, ...dates }),
  ],
  [component + "session"]: sessions,
  memberProfiles: [doc("profile", {
    ownerId: memberId, fullName: "Rania Putri", campus: "", studyProgram: "", nextStep: 2, revision: 1, updatedAt: now,
  })],
};
beforeAll(async () => {
  currentCookie = await browserCookie(current);
  addedCookie = await browserCookie(added);
  t = await testDatabase();
  const fixture = await fixtures();
  dropFixtures = fixture.drop;
  base = await fixture.archive(tables);
  next = await fixture.archive({ ...tables, [component + "session"]: [...sessions, extra] });
  await convert(t.db, base, { save, log: () => {} });
  app = createApp({ db: t.db, config: testConfig({ SITE_URL: site, BETTER_AUTH_SECRET: secret }) });
  await app.modules;
});
afterAll(async () => { await Promise.all([t.drop(), dropFixtures()]); });

/** The cookie the member's browser holds: production uses the `__Secure-` names, since the site is https. */
async function browserCookie(token: string) {
  return (await serializeSignedCookie("__Secure-better-auth.session_token", token, secret)).split(";")[0]!;
}

async function expiredCookie(route: string) {
  const token = expiredToken(route);
  const [row] = await t.db.select().from(authSession).where(eq(authSession.token, token));
  expect(row).toMatchObject({ userId: memberId, expiresAt: new Date(now - 60_000) });
  return browserCookie(token);
}

async function sessionWith(cookie: string) {
  const response = await app.handle(new Request(`${site}/api/auth/get-session`, { headers: { cookie, "cf-connecting-ip": "203.0.113.7" } }));
  expect(response.status).toBe(200);
  return response.json();
}

describe("a session converted from Convex", () => {
  it("accepts the original browser cookie across import, delta and replay, and the new session only after the delta", async () => {
    const original = { user: { id: memberId, email: "rania@example.com" }, session: { id: originalSession._id, userId: memberId } };
    expect(await sessionWith(currentCookie)).toMatchObject(original);
    expect(await sessionWith(addedCookie)).toBeNull();
    for (const replay of [false, true]) {
      const result = await delta(t.db, base, next, save);
      expect(result.conflicts).toEqual([]);
      expect(result.pending.size).toBe(replay ? 0 : 1);
      expect(await sessionWith(currentCookie)).toMatchObject(original);
      expect(await sessionWith(addedCookie)).toMatchObject({
        user: { id: "m2", email: "bima@example.com" }, session: { id: extra._id, userId: "m2" },
      });
    }
  });

  it("is signed out once it expires, or when the cookie wasn't signed with production's secret", async () => {
    expect(await sessionWith(await expiredCookie("get-session"))).toBeNull();
    const forged = (await serializeSignedCookie("__Secure-better-auth.session_token", current, "another-secret-that-is-long-enough")).split(";")[0]!;
    expect(await sessionWith(forged)).toBeNull();
  });

  it("refuses profile reads and onboarding writes with independently expired signed sessions", async () => {
    async function post(route: string, cookie: string, body: object) {
      const response = await app.handle(new Request(`${site}/members/${route}`, {
        method: "POST", headers: { cookie, origin: site, "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" },
        body: JSON.stringify(body),
      }));
      return { status: response.status, body: await response.json() };
    }
    const profile = { status: 200, body: { ownerId: memberId, fullName: "Rania Putri", revision: 1 } };
    expect(await post("profile", currentCookie, {})).toMatchObject(profile);
    // Better Auth can delete an expired session on first use. Each route gets a fresh one.
    expect(await post("profile", await expiredCookie("profile"), {})).toEqual({ status: 200, body: null });
    expect(await post("saveStep", await expiredCookie("saveStep"), {
      step: 1, revision: 1, values: { fullName: "Teman Pengujian", campus: "IPB University", studyProgram: "Ilmu Komputer", instagram: "teman.uji" },
    })).toMatchObject({ status: 401, body: { code: "UNAUTHENTICATED", message: expect.stringContaining("Masuk kembali") } });
    expect(await post("profile", currentCookie, {})).toMatchObject(profile);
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
