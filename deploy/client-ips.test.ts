import { expect, it } from "bun:test";
import { reportClientIps } from "./client-ips";

const now = Date.parse("2026-12-16T02:10:00Z");
const env = {
  KUMA_PUSH_URL: "https://kuma.example.invalid/api/push/fixture?status=down&msg=old&ping=",
  CF_ZONE_ID: "zone", CLOUDFLARE_ANALYTICS_TOKEN: "fixture-only",
};
const auth = (count: number, key = "203.0.113.7|/unlink-account") => ({ key, count });
const group = (count: number, host = "api", ip = "203.0.113.7") => ({
  count, dimensions: { clientIP: ip, clientRequestHTTPHost: `${host}.gdgocipb.com` },
});
const edge = (traffic = [group(500)], limited = 0, security = 0, by429: typeof traffic = [], scans = 0) => {
  const zone = { traffic, by429, limited: [{ count: limited }], security: [{ count: security }], scans: scans ? [{ count: scans }] : [] };
  return Response.json({ data: { viewer: { zones: [zone] } } });
};

async function collect(response: Response | Error, rows = [auth(59)], thresholds = {}) {
  const pushes: URL[] = [];
  const requests: Request[] = [];
  await reportClientIps({ ...env, ...thresholds }, async () => rows, async (url, init) => {
    if (url.host === "kuma.example.invalid") {
      pushes.push(url);
      return Response.json({ ok: true });
    }
    requests.push(new Request(url, init));
    if (response instanceof Error) throw response;
    return response;
  }, now);
  expect(requests.map((req) => req.url)).toEqual(["https://api.cloudflare.com/client/v4/graphql"]);
  expect(pushes).toHaveLength(1);
  const params = pushes[0].searchParams;
  return { status: params.get("status"), msg: params.get("msg")!, request: requests[0] };
}

it("keeps IPs separate by host, attributes 429s to the matching pair and queries only five minutes", async () => {
  const { status, msg, request } = await collect(edge([group(500), group(120, "www")], 18, 282, [group(18)]));
  expect(status).toBe("up");
  expect(msg).toContain("api 203.0.113.7 500/5m (429x18)");
  expect(msg).toContain("www 203.0.113.7 120/5m");
  expect(msg).not.toContain("120/5m (429");
  expect(msg).toContain("blocked/challenged 282 scans blocked 0");
  expect(msg).not.toContain("auth limit");
  expect(await request.json()).toMatchObject({ variables: {
    zone: "zone", hosts: ["www.gdgocipb.com", "league.gdgocipb.com", "api.gdgocipb.com"],
    start: "2026-12-16T02:05:00.000Z", end: "2026-12-16T02:10:00.000Z",
  } });
});

it("reports a custom-rule scan burst first without alerting or counting it against other clients", async () => {
  const { status, msg, request } = await collect(edge([], 0, 0, [], 1700), []);
  expect(status).toBe("up");
  expect(msg).toStartWith("5m: 429x0 blocked/challenged 0 scans blocked 1700");
  // Cloudflare filters before grouping. An unfiltered top ten could hide a real flood.
  const { query } = await request.json() as { query: string };
  const filters = Object.fromEntries(Array.from(query.matchAll(/(\w+):\s*httpRequestsAdaptiveGroups\(\s*filter:\s*\{([^}]*)\}/g),
    ([, alias, filter]) => [alias, filter]));
  for (const alias of ["traffic", "by429", "limited", "security"]) {
    expect(filters[alias]).toContain('securitySource_neq: "firewallCustom"');
  }
  expect(filters.scans).toContain('securitySource: "firewallCustom"');
  expect(filters.scans).not.toContain("securitySource_neq");
});

it("still alerts on a real flood alongside a larger scan burst", async () => {
  const { status, msg } = await collect(edge([group(501)], 0, 0, [], 1700), []);
  expect(status).toBe("down");
  expect(msg).toContain("scans blocked 1700");
  expect(msg).toContain("api 203.0.113.7 501/5m");
});

it("alerts independently on over 500, at 60 auth requests, or over 300 edge events beyond the top IPs", async () => {
  expect((await collect(edge([group(501)]))).status).toBe("down");
  const result = await collect(edge([]), [auth(60)]);
  expect(result.status).toBe("down");
  expect(result.msg).toContain("auth limit: 203.0.113.7 /unlink-account 60/60");
  expect((await collect(edge([], 101, 200), [])).status).toBe("down");
});

it("uses the configured thresholds without changing the inclusive auth comparison", async () => {
  const config = { IP_REQUEST_THRESHOLD: "80", AUTH_LIMIT: "3", EDGE_EVENT_THRESHOLD: "5" };
  expect((await collect(edge([group(80)], 4, 1), [auth(2)], config)).status).toBe("up");
  expect((await collect(edge([group(81)]), [], config)).status).toBe("down");
  expect((await collect(edge([], 4, 2), [], config)).status).toBe("down");
  const atLimit = await collect(edge([]), [auth(3)], config);
  expect(atLimit.status).toBe("down");
  expect(atLimit.msg).toContain("auth limit: 203.0.113.7 /unlink-account 3/3");
});

it("fits 250 characters without cutting an IPv6 address or losing the leading alerts", async () => {
  const ip = "2001:0db8:1234:5678:0000:0000:0000:0001";
  const rows = Array.from({ length: 20 }, (_, n) => auth(60, `192.0.2.${n + 1}|/unlink-account`));
  const groups = Array.from({ length: 10 }, (_, n) => group(510 - n, "league", ip.slice(0, -1) + n));
  const { status, msg } = await collect(edge(groups, 400, 2), rows);
  expect(status).toBe("down");
  expect(msg.length).toBeLessThanOrEqual(250);
  expect(msg).toContain("auth limit: 192.0.2.1");
  expect(msg).toContain(`league ${ip.slice(0, -1)}0 510/5m`);
  expect(msg).toMatch(/\/5m$/);
});

it("pushes auth even on timeout, HTTP rejection, GraphQL errors or missing analytics", async () => {
  for (const failure of [new DOMException("fixture-only", "TimeoutError"), new Response("fixture-only", { status: 403 }),
    Response.json({ errors: [{ message: "fixture-only" }], data: { viewer: { zones: [] } } }), Response.json({})]) {
    const { status, msg } = await collect(failure, [auth(61, "2001:db8::1|/reset-password/private-part")]);
    expect(status).toBe("down");
    expect(msg).toContain("Cloudflare unavailable");
    expect(msg).toContain("auth limit: 2001:db8::1 /other 61/60");
    expect(msg).not.toMatch(/private-part|fixture-only/);
  }
  expect((await collect(new Error("offline"))).status).toBe("up");
});

it("does not send a healthy heartbeat on a failed auth read or accept an HTTP-only acknowledgement", async () => {
  const pushes: string[] = [];
  const reject = async (url: URL) => {
    if (url.host === "kuma.example.invalid") pushes.push(url.host);
    return Response.json({ ok: false });
  };
  await expect(reportClientIps(env, async () => { throw new Error("query timeout"); }, reject)).rejects.toThrow("query timeout");
  expect(pushes).toEqual([]);
  await expect(reportClientIps(env, async () => [], reject)).rejects.toThrow("Kuma rejected push");
});
