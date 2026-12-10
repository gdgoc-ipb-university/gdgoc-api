import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { testConfig } from "../test/config";
import { type TestDatabase, testDatabase } from "../test/db";
import { type App, createApp } from "./app";
import { loadConfig } from "./config";

let t: TestDatabase;
let app: App;
beforeAll(async () => {
  t = await testDatabase();
  app = createApp({ db: t.db, config: testConfig() });
});
afterAll(() => t.drop());

describe("app", () => {
  it("answers /health", async () => {
    const response = await app.handle(new Request("http://localhost/health"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("serves an OpenAPI document that lists its routes, and not Better Auth's", async () => {
    const response = await app.handle(new Request("http://localhost/openapi/json"));
    expect(response.status).toBe(200);
    const spec = (await response.json()) as { paths: Record<string, unknown> };
    expect(Object.keys(spec.paths)).toContain("/health");
    expect(Object.keys(spec.paths).some((path) => path.startsWith("/api/auth"))).toBe(false);
  });

  it("serves Better Auth under /api/auth", async () => {
    expect((await app.handle(new Request("http://localhost/api/auth/ok"))).status).toBe(200);
    const session = await app.handle(new Request("http://localhost/api/auth/get-session"));
    expect(session.status).toBe(200);
    expect(await session.json()).toBeNull();
  });
});

describe("loadConfig", () => {
  it("defaults the port", () => {
    expect(testConfig().port).toBe(3340);
  });

  it("names every missing or malformed variable at once instead of starting", () => {
    expect(() => loadConfig({ PORT: "eighty" })).toThrow(
      'Configuration: PORT must be a port number, not "eighty"; DATABASE_URL is required; SITE_URL is required; BETTER_AUTH_SECRET must be set, at least 32 characters',
    );
  });

  it("refuses a webhook that isn't https without showing its value, which is a secret", () => {
    const attempt = () => testConfig({ INCIDENT_WEBHOOK_URL: "http://discord.example/secret-token" });
    expect(attempt).toThrow("INCIDENT_WEBHOOK_URL must be an https URL");
    expect(attempt).not.toThrow("secret-token");
  });

  it("wants Google's id and secret together", () => {
    expect(() => testConfig({ GOOGLE_CLIENT_ID: "id" })).toThrow("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set together");
    expect(testConfig({ GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "secret" }).google).toEqual({ clientId: "id", clientSecret: "secret" });
  });
});
