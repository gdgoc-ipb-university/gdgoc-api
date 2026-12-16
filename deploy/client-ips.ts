import { isIP } from "node:net";

type Env = Record<string, string | undefined>;
type Auth = { key: string; count: number };
type Fetch = (url: URL, init: RequestInit) => Promise<Response>;

// One psql round trip. Highest counters first so LIMIT cannot hide a key at the limit.
const sql = `SET statement_timeout = 2000;
SELECT json_build_object('key', left(key, 128), 'count', count)
FROM public.auth_rate_limit
WHERE last_request > (extract(epoch FROM statement_timestamp()) * 1000)::bigint - 60000
  AND last_request <= (extract(epoch FROM statement_timestamp()) * 1000)::bigint
ORDER BY count DESC, last_request DESC LIMIT 20`;

async function readAuth({ PGHOST, PGPORT, PGUSER, PGDATABASE, PGPASSFILE }: Env): Promise<Auth[]> {
  if (!PGHOST || !PGUSER || !PGDATABASE || !PGPASSFILE) throw new Error("Missing dump role settings");
  const child = Bun.spawn(["psql", "-XqAtw", "-v", "ON_ERROR_STOP=1", "-c", sql], {
    env: {
      PATH: process.env.PATH, PGHOST, PGPORT: PGPORT ?? "5432", PGUSER, PGDATABASE, PGPASSFILE,
      PGAPPNAME: "gdgoc-api-client-ips", PGCONNECT_TIMEOUT: "3",
      PGOPTIONS: "-c default_transaction_read_only=on -c max_parallel_workers_per_gather=0",
    },
    stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 7000,
  });
  const output = (await new Response(child.stdout).text()).trim();
  if (await child.exited !== 0) throw new Error("Auth counter query failed");
  return output ? output.split("\n").map((line) => JSON.parse(line)) : [];
}

const hosts = ["www.gdgocipb.com", "league.gdgocipb.com", "api.gdgocipb.com"];
const hostWindow = "datetime_geq: $start, datetime_lt: $end, clientRequestHTTPHost_in: $hosts";
const scope = `${hostWindow}, securitySource_neq: "firewallCustom"`;
const top = "limit: 10, orderBy: [count_DESC]";
const group = "count dimensions { clientIP clientRequestHTTPHost }";
// Totals must include clients outside either top ten. A missing 429 breakdown isn't a zero.
const query = `query Clients($zone: string!, $hosts: [string!]!, $start: Time!, $end: Time!) {
  viewer { zones(filter: {zoneTag: $zone}) {
    traffic: httpRequestsAdaptiveGroups(filter: {${scope}}, ${top}) { ${group} }
    by429: httpRequestsAdaptiveGroups(filter: {${scope}, edgeResponseStatus: 429}, ${top}) { ${group} }
    limited: httpRequestsAdaptiveGroups(filter: {${scope}, edgeResponseStatus: 429}, limit: 1) { count }
    security: httpRequestsAdaptiveGroups(filter: {${scope}, securityAction_in: ["block", "challenge", "js_challenge", "managed_challenge"]}, limit: 1) { count }
    scans: httpRequestsAdaptiveGroups(filter: {${hostWindow}, securitySource: "firewallCustom"}, limit: 1) { count }
  } }
}`;

type Group = { count: number; dimensions: { clientIP: string; clientRequestHTTPHost: string } };
type Total = { count: number }[];
type Zone = { traffic: Group[]; by429: Group[]; limited: Total; security: Total; scans: Total };

async function analytics(env: Env, send: Fetch, now: number) {
  const zone = env.CF_ZONE_ID, token = env.CLOUDFLARE_ANALYTICS_TOKEN;
  if (!zone || !token) return null;
  const variables = { zone, hosts, start: new Date(now - 300_000).toISOString(), end: new Date(now).toISOString() };
  const response = await send(new URL("https://api.cloudflare.com/client/v4/graphql"), {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  if (!response.ok) return null;
  const { data, errors } = await response.json() as { data?: { viewer: { zones: Zone[] } }; errors?: unknown[] };
  if (errors?.length || data?.viewer.zones.length !== 1) return null;
  const result = data.viewer.zones[0];
  for (const rows of [result.traffic, result.by429, result.limited, result.security, result.scans]) {
    if (!Array.isArray(rows) || rows.some(({ count }) => !Number.isSafeInteger(count) || count < 0)) return null;
  }
  for (const { dimensions: d } of [...result.traffic, ...result.by429]) {
    if (!hosts.includes(d.clientRequestHTTPHost) || !isIP(d.clientIP) || d.clientIP.includes("%")) return null;
  }
  return result;
}

function threshold(value: string | undefined, fallback: number) {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("Invalid monitor threshold");
  return Number(value);
}

// Never put arbitrary path segments (e.g. reset tokens), query strings or raw keys in Kuma.
const paths: Record<string, true> = {
  "/unlink-account": true, "/list-accounts": true, "/update-user": true, "/delete-user": true,
  "/change-email": true, "/change-password": true, "/sign-in/social": true, "/sign-in/email": true,
  "/sign-up/email": true, "/reset-password": true, "/request-password-reset": true, "/verify-email": true,
  "/send-verification-email": true, "/list-sessions": true, "/revoke-session": true,
  "/revoke-sessions": true, "/revoke-other-sessions": true,
};

function summarize(rows: Auth[], edge: Zone | null, env: Env) {
  const max = threshold(env.AUTH_LIMIT, 60);
  const volume = threshold(env.IP_REQUEST_THRESHOLD, 500);
  const security = threshold(env.EDGE_EVENT_THRESHOLD, 300);
  const limited = edge?.limited[0]?.count ?? 0, blocked = edge?.security[0]?.count ?? 0;
  const auth = rows.map(({ key, count }) => {
    const [ip, path] = key.split("|", 2);
    const address = isIP(ip) && !ip.includes("%") ? ip : "unknown";
    return `auth${count >= max ? " limit" : ""}: ${address} ${Object.hasOwn(paths, path) ? path : "/other"} ${count}/${max}`;
  });
  const traffic = edge?.traffic.map(({ count, dimensions: { clientIP, clientRequestHTTPHost } }) => {
    const hits = edge.by429.find(({ dimensions: d }) => d.clientIP === clientIP && d.clientRequestHTTPHost === clientRequestHTTPHost);
    return `${clientRequestHTTPHost.split(".")[0]} ${clientIP} ${count}/5m${hits ? ` (429x${hits.count})` : ""}`;
  }) ?? [];
  const down = rows.some(({ count }) => count >= max) || limited + blocked > security ||
    edge?.traffic.some(({ count }) => count > volume);

  // Keep both sources and totals visible even when a long list of IPv6 clients won't fit.
  const totals = edge
    ? `5m: 429x${limited} blocked/challenged ${blocked} scans blocked ${edge.scans[0]?.count ?? 0}`
    : "Cloudflare unavailable";
  const parts = [totals, auth[0] ?? "auth: idle", ...traffic, ...auth.slice(1)];
  let msg = parts[0];
  for (const part of parts.slice(1)) {
    const next = `${msg} · ${part}`;
    if (next.length > 250) break;
    msg = next;
  }
  return { status: down ? "down" : "up", msg };
}

export async function reportClientIps(env: Env, read = readAuth, send: Fetch = fetch, now = Date.now()) {
  const push = new URL(env.KUMA_PUSH_URL ?? "");
  if (push.protocol !== "https:" || hosts.includes(push.hostname) || !/\/api\/push\/[^/]+$/.test(push.pathname)) {
    throw new Error("Invalid Kuma endpoint");
  }
  const [auth, edge] = await Promise.all([read(env), analytics(env, send, now).catch(() => null)]);
  const { status, msg } = summarize(auth, edge, env);
  push.searchParams.set("status", status);
  push.searchParams.set("msg", msg);
  const response = await send(push, { redirect: "error", signal: AbortSignal.timeout(10_000) });
  if (!response.ok || (await response.json() as { ok?: boolean }).ok !== true) throw new Error("Kuma rejected push");
}

if (import.meta.main) {
  try {
    await reportClientIps(process.env);
  } catch {
    // Errors from fetch and URL parsing can include monitor credentials or client addresses.
    console.error("Client IP monitor failed; check settings, database access and Kuma acknowledgement");
    process.exitCode = 1;
  }
}
