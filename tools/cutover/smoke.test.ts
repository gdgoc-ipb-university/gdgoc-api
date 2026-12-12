import { expect, it } from "bun:test";
import { join } from "node:path";

it("requires an authenticated live subscription, a real payment read and an unsigned webhook refusal", async () => {
  let failure = "";
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request, server) {
      const path = new URL(request.url).pathname;
      const cookie = request.headers.get("cookie") === "captain=fixture";
      if (path === "/") return new Response("test", { headers: { "content-type": "text/html" } });
      if (path === "/api/auth/get-session" && cookie) return Response.json({ session: {}, user: { id: "captain" } });
      if (path === "/api/auth/convex/token" && cookie) return Response.json({ token: "fixture" });
      if (path === "/bot/v1/programs" && request.headers.get("authorization") === "Bearer bot") return Response.json({ programs: [] });
      if (path === "/league/payments/ngonlenin" && request.method === "POST" && !request.headers.has("authorization")) {
        return Response.json({ error: "invalid_signature" }, { status: failure === "webhook" ? 200 : 400 });
      }
      const payment = failure === "payment" ? null : { status: "paid" };
      if (path === "/leaguePayments/current" && cookie && request.method === "POST") return Response.json(payment);
      if (path === "/api/query" && request.headers.get("authorization") === "Bearer fixture" &&
        (await request.json()).path === "leaguePayments:current") return Response.json({ status: "success", value: payment });
      if (path === "/live" && cookie && request.headers.get("origin") === server.url.origin && server.upgrade(request)) return;
      return new Response("private", { status: 401 });
    },
    websocket: {
      message(socket, data) {
        const { topic, type } = JSON.parse(String(data));
        if (type === "subscribe" && topic === "member:captain") {
          socket.send(JSON.stringify({ type: failure === "live" ? "refused" : "subscribed", topic }));
        } else socket.close();
      },
    },
  });
  try {
    const url = server.url.origin;
    for (const mode of ["convex", "elysia"]) {
      for (failure of ["", "payment", "webhook", ...(mode === "elysia" ? ["live"] : [])]) {
        const child = Bun.spawn([process.execPath, join(import.meta.dir, "smoke.ts"), mode], {
          env: { SITE_URL: url, API_URL: url, LEAGUE_URL: url, CUTOVER_CONVEX: url, CUTOVER_SITE: url,
            BOT_READ_KEY: "bot", CUTOVER_COOKIE: "captain=fixture" }, stdout: "pipe", stderr: "pipe",
        });
        expect(await child.exited, `${mode}: ${failure}`).toBe(failure ? 1 : 0);
        expect(await new Response(child.stderr).text() + await new Response(child.stdout).text()).toBe("");
      }
    }
  } finally { await server.stop(true); }
});
