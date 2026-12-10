import { eq } from "drizzle-orm";
import {
  ALERT_WINDOW_MS, ALERTED_HEADER, addIps, alertKey, alertMessage, callbackError, type Failure, hostOf, isFailureStatus,
  limiterIp, pathOf, postAlert, responseError, thrownError,
} from "../packages/shared/src/lib/incident-alert";
import type { Db, Tx } from "./db/client";
import { incidentAlerts } from "./db/schema";
import { write } from "./db/write";

// Alerts to the Core Team's incident channel when members can't sign in (gdgoc-web #303, #621), ported from
// gdgoc-web convex/incidents.ts. The message, the keys and what counts as a failure are the shared helpers in
// packages/shared/src/lib/incident-alert.ts, so the API and the site's auth route alert alike.

/** How often one process asks the table about a failing key. Failures in between are only counted in memory. */
export const CLAIM_EVERY_MS = 60 * 1000;

export type ClaimResult = { post: boolean; suppressed: number; heldIps: string[] };

/**
 * Whether to post a failure now. One row per key holds its last post; within ALERT_WINDOW_MS the failure and the ones
 * the process held back (`held`) are added to `suppressed`, and their IPs (`ip` and `ips`) to the row's `ips`; the next
 * post reports both. A post returns the IPs held back, not the failure's own, which the post shows. Run inside
 * `write()`: two first failures of one key then insert one row between them.
 */
export async function claimAlert(
  tx: Tx, { key, held, ips, ip }: { key: string; held: number; ips: string[]; ip: string | null }, now: number,
): Promise<ClaimResult> {
  const [row] = await tx.select().from(incidentAlerts).where(eq(incidentAlerts.key, key)).limit(1);
  if (!row) {
    await tx.insert(incidentAlerts).values({ key, lastPostedAt: now, suppressed: 0 });
    return { post: true, suppressed: held, heldIps: addIps([], ips) };
  }
  if (now - row.lastPostedAt < ALERT_WINDOW_MS) {
    await tx.update(incidentAlerts)
      .set({ suppressed: row.suppressed + held + 1, ips: addIps(row.ips ?? [], [...ips, ip]) })
      .where(eq(incidentAlerts.id, row.id));
    return { post: false, suppressed: 0, heldIps: [] };
  }
  await tx.update(incidentAlerts).set({ lastPostedAt: now, suppressed: 0, ips: [] }).where(eq(incidentAlerts.id, row.id));
  return { post: true, suppressed: row.suppressed + held, heldIps: addIps(row.ips ?? [], ips) };
}

export type AuthHandler = (request: Request) => Promise<Response>;
type Claim = (key: string, held: number, ips: string[], ip: string | null) => Promise<ClaimResult>;
type Deps = { webhookUrl: string; host: string; claim: Claim; post?: (content: string) => Promise<number>; now?: () => number };
type HeldKeys = Map<string, { claimedAt: number; held: number; ips: string[] }>;

/** Per process: when each key last asked the table, and the failures held back since. */
const processKeys: HeldKeys = new Map();

/**
 * The auth handler with alerts: a 5xx or 429 response, a thrown error, or an OAuth callback sent to the error page for a
 * server-side reason posts to the incident channel, at most once per key every ALERT_WINDOW_MS. A successful request
 * does nothing extra. Responses alerted on carry ALERTED_HEADER, so the site's route doesn't repeat them.
 */
export function alertingHandler(handler: AuthHandler, deps: Deps, keys: HeldKeys = processKeys): AuthHandler {
  const now = deps.now ?? Date.now;
  const post = deps.post ?? ((content: string) => postAlert(deps.webhookUrl, content));

  async function report(failure: Failure, key: string, ip: string | null) {
    const at = now();
    const seen = keys.get(key);
    if (seen && at - seen.claimedAt < CLAIM_EVERY_MS) {
      seen.held += 1;
      seen.ips = addIps(seen.ips, [ip]);
      return;
    }
    keys.set(key, { claimedAt: at, held: 0, ips: [] });
    try {
      const { post: due, suppressed, heldIps } = await deps.claim(key, seen?.held ?? 0, seen?.ips ?? [], ip);
      if (!due) return;
      const status = await post(alertMessage({ source: "API", host: deps.host, failure, at, suppressed, ip, heldIps }));
      console.log(`Incident alert for ${key}: webhook answered ${status}`);
    } catch (error) {
      console.error(`Incident alert for ${key} failed: ${thrownError(error)}`);
    }
  }

  return async (request) => {
    const method = request.method;
    const path = pathOf(request.url);
    const ip = limiterIp(request.headers);
    let response: Response;
    try {
      response = await handler(request);
    } catch (error) {
      console.error(error);
      await report({ method, path, status: 500, error: thrownError(error) }, alertKey(path, 500), ip);
      return new Response(null, { status: 500, headers: { [ALERTED_HEADER]: "1" } });
    }
    const reason = callbackError(path, response);
    if (reason) {
      await report({ method, path, status: response.status, error: `callback sent the member to the error page: ${reason}` }, alertKey(path, reason), ip);
      return response;
    }
    if (!isFailureStatus(response.status)) return response;
    await report({ method, path, status: response.status, error: await responseError(response) }, alertKey(path, response.status), ip);
    const headers = new Headers(response.headers);
    headers.set(ALERTED_HEADER, "1");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  };
}

/**
 * What #3 wraps Better Auth's handler with: alerts claimed in this database. Without INCIDENT_WEBHOOK_URL it returns
 * the handler unchanged, as on a developer's machine.
 */
export function authAlerts(db: Db, config: { incidentWebhookUrl?: string; apiUrl: string }) {
  const webhookUrl = config.incidentWebhookUrl;
  return (handler: AuthHandler): AuthHandler => {
    if (!webhookUrl) return handler;
    const claim: Claim = (key, held, ips, ip) => write(db, (tx) => claimAlert(tx, { key, held, ips, ip }, Date.now()));
    return alertingHandler(handler, { webhookUrl, host: hostOf(config.apiUrl), claim });
  };
}
