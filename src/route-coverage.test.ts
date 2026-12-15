import { describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import { testConfig } from "../test/config";
import { type App, createApp } from "./app";
import { createDb } from "./db/client";
import { isBotHandler } from "./modules/bot/access";
import { isServedHandler } from "./routes";

const infrastructure: Record<string, true> = {
  "OPTIONS /": true,
  "OPTIONS /*": true,
  "GET /openapi": true,
  "GET /openapi/json": true,
  "GET /health": true,
  "WS /live": true, // Authenticated before upgrade, then authorized per topic (live/live.test.ts).
  "ALL /api/auth/*": true,
  // The provider signs the raw HTTP body. No cookie or browser session (ngonlenin.test.ts).
  "POST /league/payments/ngonlenin": true,
};

function routesOutsideServe(routes: App["routes"]) {
  const outside: string[] = [];
  for (const { method, path, handler } of routes) {
    const route = `${method} ${path}`;
    if (!Object.hasOwn(infrastructure, route) && !isServedHandler(handler) && !(path.startsWith("/bot/v1/") && isBotHandler(handler))) outside.push(route);
  }
  return outside;
}

describe("module route coverage", () => {
  it("registers every module handler through serve or a key-checked bot wrapper, regardless of HTTP method", async () => {
    const config = testConfig();
    const db = createDb(config.databaseUrl); // Bun SQL connects on first query; this test only reads the router.
    try {
      const app = createApp({ db, config });
      await app.modules;
      expect(routesOutsideServe(app.routes)).toEqual([]);
    } finally {
      await db.$client.close();
    }
  });

  it("flags raw handlers even on GET or alongside an infrastructure route", () => {
    const raw = () => "unprotected";
    const app = new Elysia().get("/api/auth/extra", raw).post("/health", raw).get("/league/payments/ngonlenin", raw).get("/bot/v1/raw", raw);
    expect(routesOutsideServe(app.routes)).toEqual(["GET /api/auth/extra", "POST /health", "GET /league/payments/ngonlenin", "GET /bot/v1/raw"]);
  });
});
