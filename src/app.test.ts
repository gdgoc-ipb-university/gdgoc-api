import { describe, expect, it } from "bun:test";
import { app } from "./app";
import { loadConfig } from "./config";

describe("app", () => {
  it("answers /health", async () => {
    const response = await app.handle(new Request("http://localhost/health"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("serves an OpenAPI document that lists its routes", async () => {
    const response = await app.handle(new Request("http://localhost/openapi/json"));
    expect(response.status).toBe(200);
    const spec = (await response.json()) as { paths: Record<string, unknown> };
    expect(Object.keys(spec.paths)).toContain("/health");
  });
});

describe("loadConfig", () => {
  it("defaults the port", () => {
    expect(loadConfig({}).port).toBe(3340);
  });

  it("names a malformed variable instead of starting", () => {
    expect(() => loadConfig({ PORT: "eighty" })).toThrow('PORT must be a port number, not "eighty"');
  });

  it("refuses a webhook that isn't https without showing its value, which is a secret", () => {
    const attempt = () => loadConfig({ INCIDENT_WEBHOOK_URL: "http://discord.example/secret-token" });
    expect(attempt).toThrow("INCIDENT_WEBHOOK_URL must be an https URL");
    expect(attempt).not.toThrow("secret-token");
  });
});
