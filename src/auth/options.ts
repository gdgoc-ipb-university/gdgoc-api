import type { BetterAuthOptions } from "better-auth/minimal";
import { CLIENT_IP_HEADER } from "../../packages/shared/src/lib/client-ip";

// Better Auth's options, ported from gdgoc-web convex/auth.ts with their reasons. Only the Convex token and its keys
// are gone from the session reads: those endpoints went with Convex (gdgoc-web ADR 0025).

type HostEnv = { siteUrl: string; leagueUrl?: string; cookieDomain?: string };

/**
 * The hosts one login covers (gdgoc-web #179, ADR 0008). The site's URL is where Google returns; the league's is trusted
 * as an origin and a callbackURL, so a sign-in started on the league lands back there. The cookie domain puts every auth
 * cookie on the shared parent domain, so a session on one host is a session on both.
 */
export function hostOptions({ siteUrl, leagueUrl, cookieDomain }: HostEnv) {
  const trustedOrigins = [siteUrl, leagueUrl].filter((url): url is string => Boolean(url));
  return { trustedOrigins, ...(cookieDomain ? { advanced: { crossSubDomainCookies: { enabled: true, domain: cookieDomain } } } : {}) };
}

/**
 * Where Better Auth finds the visitor's IP, which keys its rate limiter. The API sets CLIENT_IP_HEADER on every request
 * before Better Auth sees it (client-ip.ts), so this one header is the truth and nothing a caller sends is.
 */
export const ipAddressOptions = { ipAddressHeaders: [CLIENT_IP_HEADER] };

/** hostOptions with ipAddressOptions added under the same `advanced`, so the shared cookie domain is kept. */
export function networkOptions(env: HostEnv) {
  const { advanced, ...hosts } = hostOptions(env);
  return { ...hosts, advanced: { ...advanced, ipAddress: ipAddressOptions } };
}

/** The session check every open page makes. It only reads, so it skips the rate limit (gdgoc-web #269). */
export const SESSION_READS = ["/get-session"] as const;

/**
 * The two requests a Google sign-in makes: starting it, and Google's return (gdgoc-web #320). Members in one room share
 * one IP (campus Wi-Fi, one carrier's NAT), so a limit per IP refused the fourth member to press "Masuk". Google is the
 * only sign-in: the start only returns Google's URL, and the callback needs a state this site issued.
 */
export const SIGN_IN_PATHS = ["/sign-in/social", "/callback/google"] as const;

/**
 * Paths a room of members calls together (gdgoc-web #329): starting a Discord link, Discord's return, and signing out.
 * Linking is limited per account instead (#13); the callback needs a state its start issued; signing out only ends the
 * caller's own session.
 */
export const ACCOUNT_PATHS = ["/link-social", "/callback/discord", "/sign-out"] as const;

/** Better Auth's health check, which Uptime Kuma calls every minute (gdgoc-web #472); it takes no input. */
export const HEALTH_CHECKS = ["/ok"] as const;

/** Every other path keeps the database rate limit per client IP, such as Better Auth's own unlink, which the site doesn't use. */
export const rateLimit = {
  enabled: true, storage: "database", window: 60, max: 60,
  customRules: Object.fromEntries([...SESSION_READS, ...SIGN_IN_PATHS, ...ACCOUNT_PATHS, ...HEALTH_CHECKS].map((path) => [path, false])),
} satisfies BetterAuthOptions["rateLimit"];

/**
 * The session and its user ride in a signed cookie for five minutes (gdgoc-web #269), so the session checks an open page
 * makes read no tables in that time. The cost: a session revoked elsewhere keeps working here until then.
 */
export const sessionCache = { cookieCache: { enabled: true, maxAge: 5 * 60 } } satisfies BetterAuthOptions["session"];
