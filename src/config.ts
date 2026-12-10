// Every environment variable the API reads, checked once at startup. A missing or malformed one stops the process with
// its name, instead of failing on the first request that needs it. README's table lists them all.

export type Config = {
  /** The port the API listens on, on 127.0.0.1; its tunnel publishes it. */
  port: number;
  /** The API's public origin, as alerts name it (`https://api.gdgocipb.com` in production). */
  apiUrl: string;
  /** The incident channel's Discord webhook; unset, alerts are off (a developer's machine). Never logged. */
  incidentWebhookUrl?: string;
};

export function loadConfig(env: Record<string, string | undefined>): Config {
  const problems: string[] = [];

  const port = Number(env.PORT ?? "3340");
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push(`PORT must be a port number, not "${env.PORT}"`);

  const apiUrl = (env.API_URL ?? `http://127.0.0.1:${port}`).replace(/\/+$/, "");
  if (!URL.canParse(apiUrl)) problems.push(`API_URL must be a URL, not "${env.API_URL}"`);

  // The value is a secret, so a malformed one is named but not shown.
  const incidentWebhookUrl = env.INCIDENT_WEBHOOK_URL?.trim() || undefined;
  if (incidentWebhookUrl && !incidentWebhookUrl.startsWith("https://")) problems.push("INCIDENT_WEBHOOK_URL must be an https URL");

  if (problems.length > 0) throw new Error(`Configuration: ${problems.join("; ")}`);
  return { port, apiUrl, incidentWebhookUrl };
}
