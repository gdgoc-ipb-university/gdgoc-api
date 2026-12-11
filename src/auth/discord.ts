import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { type DiscordSettings, discordScopes, linkBusyMessage } from "../../packages/shared/src/lib/discord";

/**
 * Whether a signed-in account may start linking Discord now: null, why not in Indonesian, or how long until its next try
 * when it started too often (gdgoc-web #329).
 */
export type DiscordLinkCheck = (userId: string) => Promise<string | { retryAfterMs: number } | null>;

/**
 * Discord in Better Auth, for linking only (gdgoc-web #242), ported from convex/discordAuth.ts. Google stays the only
 * sign-in. Three locks keep Discord off the sign-in path, each tested:
 * - `/sign-in/social` refuses it;
 * - its profile never carries an email, so a callback that isn't a link stops at `email_not_found`, before Better Auth
 *   looks for an account to sign in or creates one;
 * - sign-up is off for the provider.
 * Linking needs Discord trusted, since it is never asked for an email that could vouch for the account, and different
 * emails allowed. The member's name and photo stay Google's. `/link-social` for Discord asks `check` first and takes no
 * extra scopes.
 */
export function discordAuthOptions(settings: Pick<DiscordSettings, "clientId" | "clientSecret"> | null, check: DiscordLinkCheck) {
  return {
    socialProviders: settings ? {
      discord: {
        clientId: settings.clientId, clientSecret: settings.clientSecret,
        disableDefaultScope: true, scope: [...discordScopes], disableSignUp: true,
        mapProfileToUser: () => ({ email: null, emailVerified: false }),
      },
    } : {},
    accountLinking: { trustedProviders: ["discord"], allowDifferentEmails: true },
    before: createAuthMiddleware(async (ctx) => {
      if (ctx.path === "/sign-in/social" && ctx.body?.provider === "discord") {
        throw new APIError("FORBIDDEN", { code: "DISCORD_SIGN_IN_DISABLED", message: "Discord tidak bisa dipakai untuk masuk. Masuk dengan Google, lalu hubungkan Discord dari Profil." });
      }
      if (ctx.path !== "/link-social") return;
      // Discord is the only account the site links. `/link-social` has no limit per IP (options.ts ACCOUNT_PATHS), so
      // any other provider would skip the account's limit below, and Google would add a second Google login to the user.
      if (ctx.body?.provider !== "discord") throw new APIError("FORBIDDEN", { code: "LINK_PROVIDER_REFUSED", message: "Hanya Discord yang bisa dihubungkan ke akunmu." });
      if (ctx.body.scopes?.length || ctx.body.idToken) throw new APIError("BAD_REQUEST", { code: "DISCORD_LINK_SCOPES", message: "Discord dihubungkan hanya dengan izin bawaan." });
      const session = await getSessionFromCtx(ctx);
      if (!session) return; // the endpoint answers an unauthenticated call itself
      const answer = await check(session.user.id);
      if (typeof answer === "string") throw new APIError("FORBIDDEN", { code: "DISCORD_LINK_REFUSED", message: answer });
      if (answer) {
        const seconds = Math.max(1, Math.ceil(answer.retryAfterMs / 1000));
        throw new APIError("TOO_MANY_REQUESTS", { code: "DISCORD_LINK_BUSY", message: linkBusyMessage(seconds), retryAfter: seconds }, { "Retry-After": String(seconds) });
      }
    }),
  };
}
