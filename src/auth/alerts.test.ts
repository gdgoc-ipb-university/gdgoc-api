import { afterAll, afterEach, beforeAll, expect, it, mock, spyOn } from "bun:test";
import { testConfig } from "../../test/config";
import { type TestDatabase, testDatabase } from "../../test/db";
import { createApp } from "../app";

// A failed sign-in reaches the incident channel through the app's real /api/auth route, as Convex's did; the alerting
// rules themselves are tested in src/incidents.test.ts.

const site = "http://localhost:3000";
const webhook = "https://discord.example/api/webhooks/incidents";

let database: TestDatabase;
beforeAll(async () => {
  database = await testDatabase();
});
afterAll(() => database.drop());
afterEach(() => mock.restore());

it("posts a Google sign-in that fails on the server's side to the incident channel", async () => {
  const posts: string[] = [];
  spyOn(console, "error").mockImplementation(() => {}); // Better Auth logs Google's refusal
  spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === webhook) {
      posts.push(String(init?.body));
      return new Response(null, { status: 204 });
    }
    // Google refuses the code exchange, as when its client secret was rotated without updating the API.
    if (url.startsWith("https://oauth2.googleapis.com/token")) return Response.json({ error: "invalid_client" }, { status: 401 });
    return new Response("not found", { status: 404 });
  }) as typeof fetch);
  const app = createApp({
    db: database.db,
    config: testConfig({ SITE_URL: site, GOOGLE_CLIENT_ID: "google-client", GOOGLE_CLIENT_SECRET: "google-secret", INCIDENT_WEBHOOK_URL: webhook }),
  });

  const start = await app.handle(new Request(`${site}/api/auth/sign-in/social`, {
    method: "POST", headers: { "content-type": "application/json", origin: site, "cf-connecting-ip": "203.0.113.7" },
    body: JSON.stringify({ provider: "google", callbackURL: "/dashboard" }),
  }));
  const { url } = (await start.json()) as { url: string };
  const state = new URL(url).searchParams.get("state");
  const cookie = start.headers.getSetCookie().map((set) => set.split(";")[0]).join("; ");

  const back = await app.handle(new Request(`${site}/api/auth/callback/google?code=secret-code&state=${state}`, {
    headers: { cookie, "cf-connecting-ip": "203.0.113.7" },
  }));
  expect(back.status).toBe(302);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toContain("/api/auth/callback/google");
  expect(posts[0]).toContain("callback sent the member to the error page");
  expect(posts[0]).not.toContain("secret-code");
});
