import { type Static } from "@sinclair/typebox";
import { eq } from "drizzle-orm";
import { t } from "elysia";
import { createAuth } from "../../auth/server";
import { discordLinks } from "../../db/schema/discord";
import { mutation, query, runMutation, runQuery } from "../../functions";
import type { JobHandler } from "../../jobs/handlers";
import { accountAccess } from "../access/permissions";
import { addGuildMember, currentUser, isRetryable, retryAfter, type DiscordFailure } from "./api";
import { currentLinks, discordLinking, notSetUp } from "./linking";

const busy = "Discord sedang sibuk. Kami mencoba lagi otomatis.";
const inactive = "Akun ini sedang dinonaktifkan, jadi belum ditambahkan ke server.";

/** A short reason the member can act on, or that tells them to ask staff. */
export function joinFailure(failure: DiscordFailure) {
  if (failure.code === 40007) return "Akun Discord ini diblokir dari server GDGoC IPB. Hubungi pengurus.";
  if (failure.code === 30001) return "Akun Discord-mu sudah ada di 100 server, batas dari Discord. Keluar dari salah satu server, lalu coba lagi.";
  if (failure.status === 401 || failure.code === 50025) return "Izin Discord sudah tidak berlaku. Putuskan, lalu hubungkan lagi.";
  if (failure.status === 403) return "Bot GDGoC IPB belum punya izin menambahkan member. Pengurus perlu memeriksanya.";
  if (failure.status === 404) return "Server Discord GDGoC IPB tidak ditemukan. Pengurus perlu memeriksa pengaturannya.";
  return `Discord menolak permintaan (${failure.status}${failure.code ? `, kode ${failure.code}` : ""}).`;
}

function afterFailure(failure: DiscordFailure, attempt: number) {
  // A 429 says how long to wait; Discord's own errors and network failures back off (discordApi.retryAfter).
  const delayMs = retryAfter(failure, attempt);
  if (delayMs !== null) return { kind: "retry" as const, delayMs, error: busy };
  return { kind: "failed" as const, error: isRetryable(failure) ? "Discord sedang bermasalah. Coba lagi nanti." : joinFailure(failure) };
}

export const joinTarget = query({
  internal: true, args: t.Object({ linkId: t.String() }),
  handler: async (ctx, { linkId }) => {
    const [link] = await currentLinks(ctx).where(eq(discordLinks.id, linkId));
    if (!link || link.joinStatus !== "pending") return null;
    const access = await accountAccess(ctx, link.ownerId);
    return { ownerId: link.ownerId, discordId: link.discordId, active: access?.user.emailVerified && access.active, attempts: link.attempts };
  },
});

const outcome = t.Union([
  t.Object({ kind: t.Literal("joined"), username: t.String() }),
  t.Object({ kind: t.Literal("retry"), delayMs: t.Number(), error: t.String(), username: t.Optional(t.String()) }),
  t.Object({ kind: t.Literal("failed"), error: t.String(), username: t.Optional(t.String()) }),
]);

export const recordJoin = mutation({
  internal: true,
  args: t.Object({ linkId: t.String(), attempt: t.Number(), attempts: t.Number(), outcome }),
  handler: async (ctx, { linkId, attempt, attempts, outcome }) => {
    const [link] = await currentLinks(ctx).where(eq(discordLinks.id, linkId));
    if (!link || link.joinStatus !== "pending" || link.attempts !== attempts) return;
    const base = { username: outcome.username ?? link.username, attempts: attempts + 1 };
    if (outcome.kind === "joined") {
      await ctx.db.update(discordLinks).set({ ...base, joinStatus: "joined", lastSyncedAt: Date.now(), lastError: null }).where(eq(discordLinks.id, linkId));
      if (ctx.config.discord && ctx.config.discordRoles.map) await ctx.scheduler.runAfter(0, "discordRoles.syncOwner", { ownerId: link.ownerId });
      return;
    }
    await ctx.db.update(discordLinks).set({ ...base, joinStatus: outcome.kind === "retry" ? "pending" : "failed", lastError: outcome.error }).where(eq(discordLinks.id, linkId));
    if (outcome.kind === "retry") await ctx.scheduler.runAfter(outcome.delayMs, "discord.join", { linkId, attempt: attempt + 1, attempts: base.attempts });
  },
});

/** Better Auth refreshes the access token if needed. No network call holds a database transaction open. */
export const join: JobHandler = async (ctx, { linkId, attempt, attempts = 0 }) => {
  if (typeof linkId !== "string" || typeof attempt !== "number") throw new Error("Invalid discord.join job");
  const target = await runQuery(ctx, null, joinTarget, { linkId });
  if (!target || target.attempts !== attempts) return;
  const record = (outcome: Static<typeof recordJoin.args>["outcome"]) => runMutation(ctx, null, recordJoin, { linkId, attempt, attempts, outcome });
  const settings = ctx.config.discord;
  if (!settings) return record({ kind: "failed", error: notSetUp });
  if (!target.active) return record({ kind: "failed", error: inactive });
  let accessToken: string;
  try {
    const auth = createAuth(ctx.db, ctx.config, discordLinking(ctx));
    accessToken = (await auth.api.getAccessToken({ body: { providerId: "discord", userId: target.ownerId, accountId: target.discordId } })).accessToken;
    if (!accessToken) throw new Error("Missing Discord token");
  } catch {
    return record({ kind: "failed", error: "Izin Discord sudah tidak berlaku. Putuskan, lalu hubungkan lagi." });
  }
  const me = await currentUser(accessToken);
  if (!me.ok) return record(afterFailure(me, attempt));
  const username = me.data.username;
  if (me.data.id !== target.discordId) return record({ kind: "failed", username, error: "Izin Discord ini milik akun lain. Putuskan, lalu hubungkan lagi." });
  // The member may have unlinked while Better Auth refreshed the token or Discord answered /users/@me.
  const current = await runQuery(ctx, null, joinTarget, { linkId });
  if (!current || current.attempts !== attempts) return;
  if (!current.active) return record({ kind: "failed", error: inactive });
  const added = await addGuildMember({ guildId: settings.guildId, userId: target.discordId, accessToken, botToken: settings.botToken });
  return record(added.ok ? { kind: "joined", username } : { ...afterFailure(added, attempt), username });
};
