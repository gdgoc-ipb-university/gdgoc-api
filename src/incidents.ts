import { eq } from "drizzle-orm";
import { ALERT_WINDOW_MS, addIps } from "../packages/shared/src/lib/incident-alert";
import type { Tx } from "./db/client";
import { incidentAlerts } from "./db/schema";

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
