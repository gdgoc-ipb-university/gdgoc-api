import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { betterAuth } from "better-auth/minimal";
import { Elysia } from "elysia";
import type { Config } from "../config";
import type { Db } from "../db/client";
import { newId } from "../db/id";
import { authSchema } from "../db/schema/auth";
import { authAlerts } from "../incidents";
import { withTrustedClientIp } from "./client-ip";
import { networkOptions, rateLimit, sessionCache } from "./options";

/**
 * Better Auth for the API, as gdgoc-web's convex/auth.ts set it up: Google is the only sign-in, tokens from Google are
 * kept encrypted, and the options in options.ts carry over. It reads and writes Postgres through Drizzle, each auth
 * write in one transaction, and gives new rows ids of the shape converted ones keep. Discord linking joins in #3's
 * next part.
 */
export function createAuth(db: Db, config: Config) {
  const network = networkOptions({ siteUrl: config.siteUrl, leagueUrl: config.leagueUrl, cookieDomain: config.authCookieDomain });
  return betterAuth({
    appName: "GDGoC IPB",
    baseURL: config.siteUrl,
    secret: config.betterAuthSecret,
    ...network,
    advanced: { ...network.advanced, database: { generateId: () => newId() } },
    database: drizzleAdapter(db, { provider: "pg", schema: authSchema, transaction: true }),
    socialProviders: config.google
      ? { google: { clientId: config.google.clientId, clientSecret: config.google.clientSecret, prompt: "select_account" as const } }
      : {},
    account: { encryptOAuthTokens: true },
    session: sessionCache,
    rateLimit,
  });
}

/**
 * `/api/auth/*`, where gdgoc-web's `/api/auth` forward and Google's return arrive. Every request gets the member's IP
 * decided here (client-ip.ts), and failures post to the incident channel (incidents.ts), as Convex's did.
 */
export function authRoutes(db: Db, config: Config) {
  const auth = createAuth(db, config);
  const handler = authAlerts(db, config)((request) => auth.handler(request));
  return new Elysia({ name: "auth" })
    .all("/api/auth/*", ({ request }) => handler(withTrustedClientIp(request, config.authForwardKey)), {
      detail: { hide: true },
    });
}
