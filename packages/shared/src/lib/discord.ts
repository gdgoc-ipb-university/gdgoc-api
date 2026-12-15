/**
 * Discord linking (#242, epic #241): members connect a Discord account to the account they signed in with through
 * Google, and the site adds them to the chapter's one server. Shared by Convex and the pages.
 */

/** The Convex environment variables Discord needs. Until all four are set, the Discord sections say it isn't set up yet. */
export const discordEnvNames = ["DISCORD_CLIENT_ID", "DISCORD_CLIENT_SECRET", "DISCORD_BOT_TOKEN", "DISCORD_GUILD_ID"] as const;
/** `process.env` on a Convex deployment, or a test's values. */
export type DiscordEnv = Record<string, string | undefined>;
export type DiscordSettings = { clientId: string; clientSecret: string; botToken: string; guildId: string };

/** The one place that reads Discord's settings: all four values, trimmed, or null when any is missing. */
export function discordSettings(env: DiscordEnv): DiscordSettings | null {
  const [clientId, clientSecret, botToken, guildId] = discordEnvNames.map((name) => env[name]?.trim() ?? "");
  return clientId && clientSecret && botToken && guildId ? { clientId, clientSecret, botToken, guildId } : null;
}

/** What the site asks Discord for: who the account is, and leave to add it to the chapter server. Never the email. */
export const discordScopes = ["identify", "guilds.join"] as const;

/** "Buka server": the server in Discord's app or web client, for a member the site has added. */
export function discordServerUrl(guildId: string) {
  return `https://discord.com/channels/${guildId}`;
}

export type DiscordJoinStatus = "pending" | "joined" | "failed";
export const discordJoinLabels: Record<DiscordJoinStatus, string> = {
  pending: "Sedang masuk server", joined: "Sudah di server", failed: "Belum masuk server",
};

const dateInWib = new Intl.DateTimeFormat("id-ID", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Jakarta" });
/** "12 November 2026": the day a link was made, in WIB. */
export function discordLinkedDate(at: number) {
  return dateInWib.format(at);
}

/**
 * Where a link attempt returns: the same page with `discord=terhubung`, or with Better Auth's `error` after `discord=gagal`.
 * Better Auth reads a path against the main host, so a page on the league host passes its `origin` (#630), which
 * Better Auth trusts through LEAGUE_URL.
 */
export function discordReturnUrls(here: string, origin = "") {
  const url = new URL(here, "https://site.invalid");
  for (const key of ["discord", "error", "error_description"]) url.searchParams.delete(key);
  const back = (status: string) => {
    const next = new URL(url);
    next.searchParams.set("discord", status);
    return `${origin}${next.pathname}${next.search}`;
  };
  return { callbackURL: back("terhubung"), errorCallbackURL: back("gagal") };
}

/**
 * Starting a Discord link, per account (#329): a burst of five, then one more every 12 seconds. It replaces Better Auth's
 * limit per IP address, which counted a whole room on one network together in one database row.
 */
export const discordLinkLimit = { tries: 5, refillMs: 12_000 } as const;
export type LinkTryBucket = { tokens: number; tokensAt: number };

/** Tries available now from the stored bucket; an account that never tried has the full bucket. Fractional while refilling. */
export function linkTriesAvailable(bucket: LinkTryBucket | null, now: number) {
  if (!bucket) return discordLinkLimit.tries;
  return Math.min(discordLinkLimit.tries, bucket.tokens + Math.max(0, now - bucket.tokensAt) / discordLinkLimit.refillMs);
}

/** Milliseconds until the next try, given the tries available now (below one). */
export function nextLinkTryIn(available: number) {
  return Math.ceil((1 - available) * discordLinkLimit.refillMs);
}

/** The member's message when they started linking too often, with the wait in whole seconds. */
export const linkBusyMessage = (seconds: number) => `Terlalu sering mencoba menghubungkan Discord. Coba lagi dalam ${seconds} detik.`;

/** How many times the page starts the link again by itself when the site is busy, before it shows the error. */
export const LINK_RETRIES = 3;

/**
 * How long the page waits before starting the link again after a refusal, or null to show the error instead (#329):
 * Better Auth's wait for a 429, at most a minute, and 2, 5 and 10 seconds for an overloaded server. Any other refusal
 * has a reason the member must read.
 */
export function linkRetryWait(status: number | undefined, retryAfterSeconds: unknown, attempt: number) {
  if (attempt >= LINK_RETRIES) return null;
  if (status === 429) {
    const seconds = typeof retryAfterSeconds === "number" && retryAfterSeconds > 0 ? Math.ceil(retryAfterSeconds) : 15;
    return seconds <= 60 ? seconds * 1000 : null;
  }
  if (status === 500 || status === 502 || status === 503 || status === 504) return [2_000, 5_000, 10_000][attempt];
  return null;
}

/** The member's message for Better Auth's `error` code after a link attempt failed. */
export function discordLinkError(code: string | null) {
  if (code === "account_already_linked_to_different_user") return "Akun Discord ini sudah terhubung ke akun member lain. Masuk ke Discord dengan akun lain, lalu hubungkan lagi.";
  if (code === "access_denied") return "Kamu membatalkan izin di Discord, jadi Discord belum terhubung.";
  return "Discord belum bisa dihubungkan. Coba lagi sebentar lagi.";
}
