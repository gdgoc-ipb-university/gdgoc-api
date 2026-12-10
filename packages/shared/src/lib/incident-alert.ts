import { CLIENT_IP_HEADER, clientIp } from "./client-ip";

/**
 * Alerts to the Core Team's private incident channel when members can't sign in (#303). Convex and the site's auth route
 * both use these helpers; each posts to the Discord webhook in INCIDENT_WEBHOOK_URL and does nothing while it is unset.
 */

/** One post per key (path and status) in this window; failures in between are counted and reported with the next post. */
export const ALERT_WINDOW_MS = 10 * 60 * 1000;

/** Set on an auth response Convex has already alerted on, so the site's route doesn't post the same failure again. */
export const ALERTED_HEADER = "x-gdgoc-alerted";

/**
 * Reasons an OAuth callback sends the member to the error page that point at the server, not the browser. State
 * mismatches (a stale tab, a lost cookie), a cancelled Google consent and Discord's own link rules are left out.
 */
export const SERVER_CALLBACK_ERRORS = new Set([
  "internal_server_error", "invalid_code", "unable_to_get_user_info", "unable_to_create_user", "unable_to_create_session",
  "oauth_provider_not_found",
]);

export type Failure = { method: string; path: string; status: number; error: string };

/** A status that means members can't sign in: a server error, or a rate limit. */
export const isFailureStatus = (status: number) => status >= 500 || status === 429;

/** The pathname alone: a query string can carry an OAuth code or state. */
export function pathOf(url: string) {
  try { return new URL(url).pathname; } catch { return url.split(/[?#]/)[0]; }
}

/** An error text with anything personal or secret removed, cut to one short line. */
export function scrub(text: string, max = 160) {
  const clean = text
    .replace(/[^\s@"'<>]+@[^\s@"'<>]+\.[a-z]{2,}/gi, "<email>")
    .replace(/eyJ[\w-]+\.[\w-]+(\.[\w-]+)?/g, "<token>")
    .replace(/(https?:\/\/[^\s?#"']+)[?#][^\s"']*/g, "$1")
    .replace(/\b(\d{1,3}\.\d{1,3})\.\d{1,3}\.\d{1,3}\b/g, "$1.x.x")
    .replace(/\b[0-9a-f]{1,4}(:[0-9a-f]{0,4}){3,7}\b/gi, "<ipv6>")
    .replace(/[\w-]{32,}/g, "<id>")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** "14 Nov 2026, 23:10:05 WIB". Built by hand: WIB is UTC+7 all year, and Convex's runtime may not carry time zones. */
export function wibTime(at: number) {
  const date = new Date(at + 7 * 60 * 60 * 1000);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getUTCDate()} ${months[date.getUTCMonth()]} ${date.getUTCFullYear()}, `
    + `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} WIB`;
}

/** Distinct IPs kept for the failures held back in one window, and how many of them a post lists (#621). */
export const MAX_HELD_IPS = 50;
export const MAX_LISTED_IPS = 10;

/**
 * An IP address as text, or null when the value holds anything but an address's characters (digits, hex letters, `.`
 * and `:`), so nothing a client sends in a header can add Discord formatting to a post.
 */
export function safeIp(value: string | null | undefined) {
  const ip = value?.trim();
  return ip && /^[0-9a-f.:]{2,45}$/i.test(ip) && /[.:]/.test(ip) ? ip : null;
}

/**
 * The IP Better Auth's rate limiter keys a request on in Convex (`ipAddressOptions` in `convex/auth.ts`): the header
 * the site's auth route sets, then the first `x-forwarded-for` entry. A direct caller of the Convex site URL can set
 * the header itself (#330), so this is the address the request claims.
 */
export const limiterIp = (headers: Headers) =>
  safeIp(headers.get(CLIENT_IP_HEADER)) ?? safeIp(headers.get("x-forwarded-for")?.split(",")[0]);

/** The visitor's IP as the site's auth route sees it, from Cloudflare's headers (`clientIp`). */
export const visitorIp = (headers: Headers) => safeIp(clientIp(headers));

/** `ips` with `more` added, each address once, at most MAX_HELD_IPS. */
export function addIps(ips: readonly string[], more: readonly (string | null)[]) {
  const all = new Set(ips);
  for (const ip of more) if (ip && all.size < MAX_HELD_IPS) all.add(ip);
  return [...all];
}

/** The throttle key: one per path and status, or per path and callback error. */
export const alertKey = (path: string, kind: string | number) => `${path} ${kind}`.slice(0, 200);

/** The host of a URL, or "unknown host". */
export function hostOf(url: string | undefined) {
  try { return new URL(url ?? "").host || "unknown host"; } catch { return "unknown host"; }
}

/** The Discord message. Every value is already scrubbed or fixed text. */
export function alertMessage(input: {
  source: string; host: string; failure: Failure; at: number; suppressed: number; ip?: string | null; heldIps?: readonly string[];
}) {
  const { source, host, failure, at, suppressed, heldIps = [] } = input;
  const lines = [
    `**Sign-in alert** from ${source} · ${host}`,
    `\`${failure.method} ${failure.path}\` → ${failure.status}`,
    `IP: ${safeIp(input.ip) ?? "unknown"}`,
    `Time: ${wibTime(at)}`,
    `Error: ${scrub(failure.error) || "(none)"}`,
  ];
  if (suppressed > 0) lines.push(`Also ${suppressed} more of these since the last alert.`);
  const held = heldIps.map(safeIp).filter((ip): ip is string => Boolean(ip));
  if (held.length > 0) {
    const count = held.length >= MAX_HELD_IPS ? `${MAX_HELD_IPS} or more` : String(held.length);
    const listed = held.slice(0, MAX_LISTED_IPS).join(", ") + (held.length > MAX_LISTED_IPS ? ", …" : "");
    lines.push(`IPs since the last alert: ${count} (${listed})`);
  }
  return lines.join("\n").slice(0, 1900);
}

/** A short error from a failed auth response: Better Auth's `code` or `message`, else the body's start, else the status. */
export async function responseError(response: Response) {
  let text = "";
  try { text = (await response.clone().text()).slice(0, 2000); } catch { /* body already used or unreadable */ }
  try {
    const body = JSON.parse(text) as { code?: unknown; message?: unknown };
    const value = typeof body.code === "string" ? body.code : typeof body.message === "string" ? body.message : "";
    if (value) return scrub(value);
  } catch { /* not JSON */ }
  return scrub(text) || response.statusText || `HTTP ${response.status}`;
}

/** The server-side error an OAuth callback redirected to, if any. */
export function callbackError(path: string, response: Response) {
  if (!path.includes("/callback/") || response.status < 300 || response.status >= 400) return undefined;
  const location = response.headers.get("location");
  if (!location) return undefined;
  try {
    const error = new URL(location, "https://site.invalid").searchParams.get("error");
    return error && SERVER_CALLBACK_ERRORS.has(error) ? error : undefined;
  } catch { return undefined; }
}

/** An error thrown while handling a request, as a short line. */
export function thrownError(error: unknown) {
  if (!(error instanceof Error)) return scrub(String(error));
  const cause = (error as { cause?: { code?: unknown } }).cause?.code;
  return scrub(`${error.name}: ${error.message}${typeof cause === "string" ? ` (${cause})` : ""}`);
}

/** Posts one message to the webhook; never throws, and gives up after a few seconds. Returns the HTTP status, or 0. */
export async function postAlert(webhookUrl: string, content: string, fetcher: typeof fetch = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const response = await fetcher(webhookUrl, {
      method: "POST", headers: { "content-type": "application/json" }, signal: controller.signal,
      body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
    });
    return response.status;
  } catch {
    return 0;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * An in-memory throttle: `take` says whether to post now, and how many were held back since the last post and from
 * which IPs. It lives as long as the process or isolate that holds it.
 */
export function createThrottle(windowMs = ALERT_WINDOW_MS) {
  const keys = new Map<string, { lastAt: number; held: number; ips: string[] }>();
  return {
    /** `ip` is the failing request's address; the distinct addresses held back come out with the next post. */
    take(key: string, now: number, ip: string | null = null) {
      const entry = keys.get(key);
      if (entry && now - entry.lastAt < windowMs) {
        entry.held += 1;
        entry.ips = addIps(entry.ips, [ip]);
        return { post: false, suppressed: 0, heldIps: [] as string[] };
      }
      keys.set(key, { lastAt: now, held: 0, ips: [] });
      return { post: true, suppressed: entry?.held ?? 0, heldIps: entry?.ips ?? [] };
    },
  };
}
