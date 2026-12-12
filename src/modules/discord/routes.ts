import { and, eq } from "drizzle-orm";
import { Elysia, t } from "elysia";
import { discordServerUrl } from "../../../packages/shared/src/lib/discord";
import { authAccount } from "../../db/schema/auth";
import { discordLinks } from "../../db/schema/discord";
import { ApiError, mutation, query } from "../../functions";
import { type RouteDeps, serve } from "../../routes";
import { shownAccess, unauthenticated } from "../access/permissions";
import { currentLinkOf, deactivated, linkOf } from "./linking";
import { removeLink } from "./links";

/** Visible during onboarding and to Tech League entrants, including those without a member profile. */
export const mine = query({
  args: t.Object({}),
  handler: async (ctx) => {
    const access = await shownAccess(ctx);
    if (!access?.user.emailVerified) return null;
    const settings = ctx.config.discord;
    const link = await linkOf(ctx, access.user.id);
    return {
      configured: Boolean(settings), serverUrl: settings ? discordServerUrl(settings.guildId) : null,
      leagueRoles: Boolean(settings && ctx.config.discordRoles.map?.league),
      link: link ? {
        username: link.username, linkedAt: link.linkedAt, joinStatus: link.joinStatus,
        lastSyncedAt: link.lastSyncedAt, lastError: link.lastError,
      } : null,
    };
  },
});

export const unlink = mutation({
  args: t.Object({}),
  handler: async (ctx) => {
    const access = await shownAccess(ctx);
    if (!access?.user.emailVerified) throw unauthenticated();
    const ownerId = access.user.id;
    await ctx.db.delete(authAccount).where(and(eq(authAccount.userId, ownerId), eq(authAccount.providerId, "discord")));
    await removeLink(ctx, ownerId);
    return null;
  },
});

export const retryJoin = mutation({
  args: t.Object({}),
  handler: async (ctx) => {
    const access = await shownAccess(ctx);
    if (!access?.user.emailVerified) throw unauthenticated();
    if (!access.active) throw new ApiError("DEACTIVATED", deactivated, 403);
    const link = await currentLinkOf(ctx, access.user.id);
    if (!link) throw new ApiError("NOT_FOUND", "Discord belum terhubung.", 404);
    if (link.joinStatus !== "failed") return null;
    await ctx.db.update(discordLinks).set({ joinStatus: "pending", lastError: null }).where(eq(discordLinks.id, link.id));
    await ctx.scheduler.runAfter(0, "discord.join", { linkId: link.id, attempt: 0, attempts: link.attempts });
    return null;
  },
});

const detail = { tags: ["Discord"] };
export const discordRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/discord" })
  .post("/mine", serve(deps, mine), { body: mine.args, detail })
  .post("/unlink", serve(deps, unlink), { body: unlink.args, detail })
  .post("/retryJoin", serve(deps, retryJoin), { body: retryJoin.args, detail });
