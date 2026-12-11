import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { serializeSignedCookie } from "better-call";
import { Elysia, t } from "elysia";
import { testConfig } from "../test/config";
import { type TestDatabase, testDatabase } from "../test/db";
import { createApp } from "./app";
import { authServer } from "./auth/server";
import { authSession, authUser } from "./db/schema/auth";
import { viewAs } from "./db/schema/members";
import { action, ApiError, mutation, query } from "./functions";
import { type RouteDeps, serve } from "./routes";

// The route helper every module serves its functions with, through the whole app as a browser reaches it.

const site = "http://localhost:3000";
const league = "http://localhost:3001";
const env = { SITE_URL: site, LEAGUE_URL: league };

let database: TestDatabase;
let cookie: string;
beforeAll(async () => {
  database = await testDatabase();
  const at = new Date();
  await database.db.insert(authUser).values({ id: "m1", name: "Rania", email: "rania@example.com", emailVerified: true, createdAt: at, updatedAt: at });
  await database.db.insert(authSession).values({ id: "s1", token: "session-token", userId: "m1", expiresAt: new Date(Date.now() + 86_400_000), createdAt: at, updatedAt: at });
  cookie = (await serializeSignedCookie("better-auth.session_token", "session-token", testConfig(env).betterAuthSecret)).split(";")[0]!;
});
afterAll(() => database.drop());

const whoami = query({ args: t.Object({}), handler: async ({ identity }) => identity });
const greet = mutation({ args: t.Object({ name: t.String() }), handler: async (_, { name }) => `Halo, ${name}` });
const refuse = mutation({ args: t.Object({}), handler: async () => { throw new ApiError("TEAM_FULL", "Tim sudah penuh.", 409); } });
const crash = query({ args: t.Object({}), handler: async () => { throw new Error("database password in this message"); } });
let relayed = 0;
const relay = action({
  args: t.Object({ name: t.String() }),
  handler: async (ctx, { name }) => {
    relayed += 1;
    return { caller: (await ctx.runQuery(whoami, {}))?.subject ?? null, greeting: await ctx.runMutation(greet, { name }) };
  },
});

function app(extra: Record<string, string> = {}) {
  const config = testConfig({ ...env, ...extra });
  const deps: RouteDeps = { db: database.db, config, identityOf: authServer(database.db, config).identityOf };
  return createApp({ db: database.db, config }).use(new Elysia({ prefix: "/test" })
    .post("/whoami", serve(deps, whoami), { body: whoami.args })
    .post("/greet", serve(deps, greet), { body: greet.args })
    .post("/refuse", serve(deps, refuse), { body: refuse.args })
    .post("/crash", serve(deps, crash), { body: crash.args })
    .post("/relay", serve(deps, relay), { body: relay.args }));
}

async function call(path: string, body: unknown, headers: Record<string, string> = {}, extra?: Record<string, string>) {
  const response = await app(extra).handle(new Request(`http://localhost:3104${path}`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json() };
}

describe("serving a function", () => {
  it("knows the caller by their session cookie, and nobody without one", async () => {
    expect(await call("/test/whoami", {}, { cookie })).toEqual({
      status: 200, body: { subject: "m1", sessionId: "s1", email: "rania@example.com", emailVerified: true, name: "Rania" },
    });
    // JSON null, not an empty body, and a string as a JSON string, as Convex answered.
    expect(await call("/test/whoami", {})).toEqual({ status: 200, body: null });
  });

  it("runs a mutation only for a request from the site or the league, so another page can't post with the cookie", async () => {
    expect(await call("/test/greet", { name: "Bima" }, { cookie, origin: site })).toEqual({ status: 200, body: "Halo, Bima" });
    expect((await call("/test/greet", { name: "Bima" }, { cookie, origin: league })).status).toBe(200);
    const refused: Record<string, string>[] = [{ cookie, origin: "https://evil.gdgocipb.com" }, { cookie }];
    for (const headers of refused) {
      expect(await call("/test/greet", { name: "Bima" }, headers)).toEqual({
        status: 403, body: { code: "ORIGIN_REFUSED", message: "Permintaan ini harus datang dari situs GDGoC IPB." },
      });
    }
  });

  it("answers every error as { code, message }, keeping a crash's message in the log", async () => {
    expect(await call("/test/refuse", {}, { origin: site })).toEqual({ status: 409, body: { code: "TEAM_FULL", message: "Tim sudah penuh." } });
    expect(await call("/test/greet", { name: 7 }, { origin: site })).toEqual({ status: 400, body: { code: "INVALID_ARGUMENT", message: "Data yang dikirim tidak sesuai." } });
    const log = spyOn(console, "error").mockImplementation(() => {});
    expect(await call("/test/crash", {})).toEqual({ status: 500, body: { code: "INTERNAL", message: "Terjadi kesalahan. Coba lagi sebentar lagi." } });
    expect(log).toHaveBeenCalledWith("Unhandled error in a route:", expect.objectContaining({ message: "database password in this message" }));
    log.mockRestore();
  });

  it("runs an action's queries and mutations as its caller, only from the site or the league, and never during a view", async () => {
    expect(await call("/test/relay", { name: "Bima" }, { cookie, origin: site })).toEqual({ status: 200, body: { caller: "m1", greeting: "Halo, Bima" } });
    expect((await call("/test/relay", { name: "Bima" }, { cookie })).body).toMatchObject({ code: "ORIGIN_REFUSED" });
    const before = relayed;
    const started = Date.now();
    await database.db.insert(viewAs).values({ sessionId: "s1", actorId: "m1", mode: "role", reason: "Tiket uji", detail: "role:", startedAt: started, expiresAt: started + 900_000 });
    try {
      expect(await call("/test/relay", { name: "Bima" }, { cookie, origin: site })).toMatchObject({ status: 403, body: { code: "VIEW_AS_READ_ONLY" } });
      expect(relayed).toBe(before);
    } finally {
      await database.db.delete(viewAs);
    }
  });

  it("gives internal functions no route", () => {
    const deps: RouteDeps = { db: database.db, config: testConfig(env), identityOf: async () => null };
    expect(() => serve(deps, query({ args: t.Object({}), handler: async () => null, internal: true }))).toThrow("Internal functions have no route.");
  });

  it("lets the site and the league call from the browser with the cookie, and no other origin", async () => {
    const preflight = (origin: string) => app().handle(new Request("http://localhost:3104/auth/configuration", {
      method: "OPTIONS", headers: { origin, "access-control-request-method": "POST" },
    }));
    for (const origin of [site, league]) {
      const response = await preflight(origin);
      expect(response.headers.get("access-control-allow-origin")).toBe(origin);
      expect(response.headers.get("access-control-allow-credentials")).toBe("true");
    }
    expect((await preflight("https://evil.example")).headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("auth.configuration", () => {
  it("says whether Google sign-in is set up", async () => {
    expect((await call("/auth/configuration", {})).body).toEqual({ googleEnabled: false });
    expect((await call("/auth/configuration", {}, {}, { GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "secret" })).body).toEqual({ googleEnabled: true });
  });
});
