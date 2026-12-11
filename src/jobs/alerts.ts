import { hostOf, postAlert, scrub, thrownError, wibTime } from "../../packages/shared/src/lib/incident-alert";
import type { Config } from "../config";
import type { Db } from "../db/client";
import { write } from "../db/write";
import { claimAlert } from "../incidents";

/** Tells the incident channel a job failed its last try. Never throws: the job's own failure is what matters. */
export type JobAlert = (name: string, error: unknown, attempts: number) => Promise<void>;

/**
 * Alerts throttled per job through the sign-in alerts' table: at most one post per job every ten minutes, with how many
 * were held back since. Without INCIDENT_WEBHOOK_URL the failure only goes to the log.
 */
export function jobAlerts(db: Db, config: Pick<Config, "incidentWebhookUrl" | "apiUrl">, fetcher: typeof fetch = fetch): JobAlert {
  return async (name, error, attempts) => {
    const message = thrownError(error);
    console.error(`Job ${name} failed after ${attempts} ${attempts === 1 ? "try" : "tries"}: ${message}`);
    const webhookUrl = config.incidentWebhookUrl;
    if (!webhookUrl) return;
    try {
      const at = Date.now();
      const claim = await write(db, (tx) => claimAlert(tx, { key: `job ${name}`, held: 0, ips: [], ip: null }, at));
      if (!claim.post) return;
      const lines = [
        `**Job alert** from the worker · ${hostOf(config.apiUrl)}`,
        `Job: \`${scrub(name, 80)}\`, failed after ${attempts} ${attempts === 1 ? "try" : "tries"}`,
        `Time: ${wibTime(at)}`,
        `Error: ${message || "(none)"}`,
      ];
      if (claim.suppressed > 0) lines.push(`Also ${claim.suppressed} more of these since the last alert.`);
      await postAlert(webhookUrl, lines.join("\n"), fetcher);
    } catch (alertError) {
      console.error(`Job alert for ${name} failed: ${thrownError(alertError)}`);
    }
  };
}
