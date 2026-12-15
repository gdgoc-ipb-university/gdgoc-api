import { expect, it } from "bun:test";
import { join } from "node:path";

it("requires a successful payment read even without an attempt, a live subscription and unsigned webhook refusal", async () => {
  let scenario = "";
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request, server) {
      const path = new URL(request.url).pathname;
      const cookie = request.headers.get("cookie") === "member=fixture";
      if (path === "/") return new Response("test", { headers: { "content-type": "text/html" } });
      if (path === "/api/auth/get-session" && cookie) return Response.json({ session: {}, user: { id: "member" } });
      if (path === "/api/auth/convex/token" && cookie) return Response.json({ token: "fixture" });
      if (path === "/bot/v1/programs" && request.headers.get("authorization") === "Bearer bot") return Response.json({ programs: [] });
      if (path === "/league/payments/ngonlenin" && request.method === "POST" && !request.headers.has("authorization")) {
        return Response.json({ error: "invalid_signature" }, { status: scenario === "webhook" ? 200 : 400 });
      }
      const payment = scenario === "paid" ? { status: "paid" } : scenario === "missing status" ? {} :
        scenario === "error" ? { status: "error" } : null;
      const status = scenario === "http" ? 500 : 200;
      if (path === "/leaguePayments/current" && cookie && request.method === "POST") return Response.json(payment, { status });
      if (path === "/api/query" && request.method === "POST" && request.headers.get("authorization") === "Bearer fixture" &&
        (await request.json()).path === "leaguePayments:current") {
        if (scenario === "query error") return Response.json({ status: "error", value: null });
        if (scenario === "missing value") return Response.json({ status: "success" });
        return Response.json({ status: "success", value: payment }, { status });
      }
      if (path === "/live" && cookie && request.headers.get("origin") === server.url.origin && server.upgrade(request)) return;
      return new Response("private", { status: 401 });
    },
    websocket: {
      message(socket, data) {
        const { topic, type } = JSON.parse(String(data));
        if (type === "subscribe" && topic === "member:member") {
          socket.send(JSON.stringify({ type: scenario === "live" ? "refused" : "subscribed", topic }));
        } else socket.close();
      },
    },
  });
  try {
    const url = server.url.origin;
    for (const mode of ["convex", "elysia"]) {
      const failures = mode === "elysia" ? ["live"] : ["query error", "missing value"];
      for (scenario of ["no payment", "paid", "missing status", "error", "http", "webhook", ...failures]) {
        const child = Bun.spawn([process.execPath, join(import.meta.dir, "smoke.ts"), mode], {
          env: { SITE_URL: url, API_URL: url, LEAGUE_URL: url, CUTOVER_CONVEX: url, CUTOVER_SITE: url,
            BOT_READ_KEY: "bot", CUTOVER_COOKIE: "member=fixture" }, stdout: "pipe", stderr: "pipe",
        });
        expect(await child.exited, `${mode}: ${scenario}`).toBe(scenario === "no payment" || scenario === "paid" ? 0 : 1);
        expect(await new Response(child.stderr).text() + await new Response(child.stdout).text()).toBe("");
      }
    }
  } finally { await server.stop(true); }
});
