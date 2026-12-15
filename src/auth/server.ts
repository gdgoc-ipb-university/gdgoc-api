import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { betterAuth } from "better-auth/minimal";
import { Elysia } from "elysia";
import type { Config } from "../config";
import type { Db } from "../db/client";
import { rowId } from "../db/id";
import { authSchema } from "../db/schema/auth";
import { authAlerts } from "../incidents";
import type { Identity } from "../functions";
import { withTrustedClientIp } from "./client-ip";
import { type DiscordAccountHandlers, type DiscordLinkCheck, discordAccountHooks, discordAuthOptions } from "./discord";
import { networkOptions, rateLimit, sessionCache } from "./options";

/** What the Discord module (#13) gives sign-in: the check before a link, and what happens once one is made or removed. */
export type DiscordLinking = { check: DiscordLinkCheck; handlers: DiscordAccountHandlers };

/**
 * Better Auth for the API, as gdgoc-web's convex/auth.ts set it up: Google is the only sign-in, tokens from Google are
 * kept encrypted, and the options in options.ts carry over. It reads and writes Postgres through Drizzle and gives new
 * rows ids of the shape converted ones keep. Discord can be linked once its four settings are set and the Discord
 * module provides `discord`; until then it stays out, as Convex left it out without settings.
 */
export function createAuth(db: Db, config: Config, discord?: DiscordLinking) {
  const network = networkOptions({ siteUrl: config.siteUrl, leagueUrl: config.leagueUrl, cookieDomain: config.authCookieDomain });
  const linking = config.discord && discord ? discordAuthOptions(config.discord, discord.check) : null;
  return betterAuth({
    appName: "GDGoC IPB",
    baseURL: config.siteUrl,
    secret: config.betterAuthSecret,
    ...network,
    advanced: { ...network.advanced, database: { generateId: ({ model }) => rowId(`_components/betterAuth/${model}`) } },
    database: drizzleAdapter(db, { provider: "pg", schema: authSchema, transaction: true }),
    socialProviders: {
      ...(config.google ? { google: { clientId: config.google.clientId, clientSecret: config.google.clientSecret, prompt: "select_account" as const } } : {}),
      ...linking?.socialProviders,
    },
    account: { encryptOAuthTokens: true, ...(linking ? { accountLinking: linking.accountLinking } : {}) },
    ...(linking && discord ? { hooks: { before: linking.before }, databaseHooks: discordAccountHooks(discord.handlers) } : {}),
    session: sessionCache,
    rateLimit,
  });
}

/**
 * Better Auth for the app, from one instance:
 * - `routes`: `/api/auth/*`, where gdgoc-web's `/api/auth` forward and Google's return arrive. Every request gets the
 *   member's IP decided here (client-ip.ts), and failures post to the incident channel (incidents.ts), as Convex's did;
 * - `identityOf`: who a request comes from by its session cookie, null when signed out or the session ended.
 */
export function authServer(db: Db, config: Config, discord?: DiscordLinking) {
  const auth = createAuth(db, config, discord);
  const handler = authAlerts(db, config)((request) => auth.handler(request));
  return {
    routes: new Elysia({ name: "auth" })
      .all("/api/auth/*", ({ request }) => handler(withTrustedClientIp(request, config.authForwardKey)), {
        detail: { hide: true },
      }),
    identityOf: async (request: Request): Promise<Identity | null> => {
      const found = await auth.api.getSession({ headers: request.headers });
      if (!found) return null;
      const { user, session } = found;
      return { subject: user.id, sessionId: session.id, email: user.email, emailVerified: user.emailVerified, name: user.name };
    },
  };
}
