import { type DiscordSettings, discordSettings } from "../packages/shared/src/lib/discord";
import { type DiscordRoleMap, discordRoleMap } from "../packages/shared/src/lib/discord-roles";
import { documentsClosesAt } from "../packages/shared/src/lib/league-document";
import { type LeagueMaintenance, maintenanceFrom } from "../packages/shared/src/lib/league-maintenance";
import { submissionClosesAt } from "../packages/shared/src/lib/league-submission";
import { closeOverride } from "../packages/shared/src/lib/league-time";
import { ngonleninConfig } from "../packages/shared/src/lib/ngonlenin";
import { bucketConfig, type BucketConfig } from "../packages/shared/src/lib/s3-sign";

// Every environment variable the API reads, checked once at startup. A missing or malformed one stops the process with
// its name, instead of failing on the first request that needs it. Secrets are named, never shown. README's table
// lists them all.

export type Config = {
  /** The port the API listens on, on 127.0.0.1; its tunnel publishes it. */
  port: number;
  databaseUrl: string;
  botSyncKey?: string;
  botReadKey?: string;
  voyageApiKey?: string;
  /** The API's public origin, as alerts name it (`https://api.gdgocipb.com` in production). */
  apiUrl: string;
  /** The incident channel's Discord webhook; unset, alerts are off (a developer's machine). */
  incidentWebhookUrl?: string;
  /** Where sign-in starts and Google returns: the site, which forwards `/api/auth` here (gdgoc-web ADR 0008). */
  siteUrl: string;
  /** Tech League's host, trusted as an origin and a callbackURL. */
  leagueUrl?: string;
  /** The parent domain every auth cookie goes on, so one login covers both hosts. */
  authCookieDomain?: string;
  /** Signs cookies and encrypts OAuth tokens. Must be production's value, or every member is signed out. */
  betterAuthSecret: string;
  /** Google sign-in; without it, sign-in is off (a developer's machine without credentials). */
  google?: { clientId: string; clientSecret: string };
  /** Shared with gdgoc-web's `/api/auth` forward, so the member's IP it sends is believed (src/auth/client-ip.ts). */
  authForwardKey?: string;
  /** Discord linking and the server join: all four DISCORD_ variables, or null and Discord stays off, as in Convex. */
  discord: DiscordSettings | null;
  /** DISCORD_ROLE_IDS, the roles the site manages (#13): null and a problem while it is malformed, null alone while unset. */
  discordRoles: { map: DiscordRoleMap | null; problem: string | null };
  leagueBucket: BucketConfig | null;
  /** Members' own photos (#7): the R2 credentials with MEMBER_PHOTOS_BUCKET, or null and uploads are off. */
  photoBucket: BucketConfig | null;
  /** Assignments use a private bucket separate from photos and Tech League. */
  assignmentBucket: BucketConfig | null;
  /** Owners' verified emails, lower case (APPRECIATION_ADMIN_EMAILS); they hold every permission. */
  ownerEmails: string[];
  /**
   * `LEAGUE_TEAMS_OPEN=true`: Tech League's team registration, and the member oprec's league path, open early. For the
   * development deployment behind staging only; production never sets it.
   */
  leagueTeamsOpen: boolean;
  leagueMaintenance: LeagueMaintenance | null;
  leaguePaymentConfigured: boolean;
  ngonlenin: ReturnType<typeof ngonleninConfig>;
  ngonleninWebhookSecret?: string;
  leaguePaymentTest: boolean;
  leagueSubmissionsOpen: boolean;
  leagueSubmissionsClosesAt: number;
  leagueVerificationConcurrency: number;
  leagueVerificationAlertMinutes: number;
  leagueDocumentsClosesAt: number;
};

export function loadConfig(env: Record<string, string | undefined>): Config {
  const problems: string[] = [];
  const value = (name: string) => env[name]?.trim() || undefined;
  const url = (name: string) => {
    const given = value(name)?.replace(/\/+$/, "");
    if (given && !URL.canParse(given)) problems.push(`${name} must be a URL, not "${given}"`);
    return given;
  };

  const leagueVerificationConcurrency = Number(env.LEAGUE_VERIFICATION_CONCURRENCY ?? 8);
  if (!Number.isInteger(leagueVerificationConcurrency) || leagueVerificationConcurrency < 1 || leagueVerificationConcurrency > 64) {
    problems.push("LEAGUE_VERIFICATION_CONCURRENCY must be an integer from 1 to 64");
  }
  const leagueVerificationAlertMinutes = Number(env.LEAGUE_VERIFICATION_ALERT_MINUTES ?? 5);
  if (!Number.isSafeInteger(leagueVerificationAlertMinutes) || leagueVerificationAlertMinutes < 1) {
    problems.push("LEAGUE_VERIFICATION_ALERT_MINUTES must be a positive integer");
  }
  const port = Number(env.PORT ?? "3340");
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push(`PORT must be a port number, not "${env.PORT}"`);

  const databaseUrl = value("DATABASE_URL");
  if (!databaseUrl) problems.push("DATABASE_URL is required");

  const apiUrl = url("API_URL") ?? `http://127.0.0.1:${port}`;

  const incidentWebhookUrl = value("INCIDENT_WEBHOOK_URL");
  if (incidentWebhookUrl && !incidentWebhookUrl.startsWith("https://")) problems.push("INCIDENT_WEBHOOK_URL must be an https URL");

  const siteUrl = url("SITE_URL");
  if (!siteUrl) problems.push("SITE_URL is required");

  const betterAuthSecret = value("BETTER_AUTH_SECRET");
  if (!betterAuthSecret || betterAuthSecret.length < 32) problems.push("BETTER_AUTH_SECRET must be set, at least 32 characters");

  const googleId = value("GOOGLE_CLIENT_ID");
  const googleSecret = value("GOOGLE_CLIENT_SECRET");
  if (Boolean(googleId) !== Boolean(googleSecret)) problems.push("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set together");

  if (problems.length > 0) throw new Error(`Configuration: ${problems.join("; ")}`);
  return {
    botSyncKey: value("BOT_SYNC_KEY"),
    botReadKey: value("BOT_READ_KEY"),
    voyageApiKey: value("VOYAGE_API_KEY"),
    port, databaseUrl: databaseUrl!, apiUrl, incidentWebhookUrl, siteUrl: siteUrl!, leagueUrl: url("LEAGUE_URL"),
    authCookieDomain: value("AUTH_COOKIE_DOMAIN"), betterAuthSecret: betterAuthSecret!,
    google: googleId && googleSecret ? { clientId: googleId, clientSecret: googleSecret } : undefined,
    authForwardKey: value("AUTH_FORWARD_KEY"), discord: discordSettings(env), discordRoles: discordRoleMap(env),
    leagueBucket: bucketConfig(env),
    assignmentBucket: bucketConfig({ ...env, LEAGUE_SUBMISSIONS_BUCKET: env.ASSIGNMENT_SUBMISSIONS_BUCKET }),
    photoBucket: bucketConfig({ ...env, LEAGUE_SUBMISSIONS_BUCKET: env.MEMBER_PHOTOS_BUCKET }),
    ownerEmails: (env.APPRECIATION_ADMIN_EMAILS ?? "").split(",").map((email) => email.trim().toLowerCase()).filter(Boolean),
    leagueMaintenance: maintenanceFrom(env),
    leaguePaymentConfigured: ngonleninConfig(env) !== null,
    ngonlenin: ngonleninConfig(env),
    ngonleninWebhookSecret: env.NGONLENIN_WEBHOOK_SECRET?.trim() || undefined,
    leaguePaymentTest: env.LEAGUE_PAYMENT_TEST === "true",
    leagueSubmissionsOpen: env.LEAGUE_SUBMISSIONS_OPEN === "true",
    leagueVerificationConcurrency,
    leagueVerificationAlertMinutes,
    leagueSubmissionsClosesAt: closeOverride(env.LEAGUE_SUBMISSIONS_CLOSES_AT) ?? submissionClosesAt,
    leagueDocumentsClosesAt: closeOverride(env.LEAGUE_DOCUMENTS_CLOSES_AT) ?? documentsClosesAt,
    leagueTeamsOpen: env.LEAGUE_TEAMS_OPEN === "true",
  };
}
