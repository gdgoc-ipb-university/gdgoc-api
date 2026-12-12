import { t } from "elysia";
import { discordRoleKeys, type DiscordRoleKey } from "../../../packages/shared/src/lib/discord-roles";
import { action, ApiError, query } from "../../functions";
import { memberRoles } from "./api";
import { roleFailure } from "./apply-roles";
import { cursor, linkPage } from "./reconcile";
import { wantedFor } from "./sync";

const previewPage = query({
  internal: true, args: t.Object({ cursor: t.Union([cursor, t.Null()]) }),
  handler: async (ctx, { cursor }) => {
    const { page, next } = await linkPage(ctx, cursor);
    const links = await Promise.all(page.filter((row) => row.providerAccountId !== null && row.joinStatus === "joined").map(async (row) => ({
      discordId: row.discordId, username: row.username, wanted: await wantedFor(ctx, row.ownerId),
    })));
    return { links, cursor: next };
  },
});

/** Operator-only dry run before adding a managed role ID. Never expose Discord IDs through an HTTP route. */
export const preview = action({
  internal: true, args: t.Object({ key: t.String(), roleId: t.String() }),
  handler: async (ctx, { key, roleId }) => {
    const settings = ctx.config.discord;
    if (!settings) throw new ApiError("NOT_CONFIGURED", "Discord belum disiapkan di deployment ini.", 400);
    if (!(discordRoleKeys as readonly string[]).includes(key)) throw new ApiError("VALIDATION", `Peran "${key}" tidak dikenal. Pilihannya: ${discordRoleKeys.join(", ")}.`, 400);
    if (!/^\d{17,20}$/.test(roleId)) throw new ApiError("VALIDATION", "roleId bukan ID Discord.", 400);
    const wouldLose: { discordId: string; username: string | null }[] = [];
    const unread: { discordId: string; error: string }[] = [];
    let checked = 0;
    let cursor: { creationTime: number; id: string } | null = null;
    do {
      const page: Awaited<ReturnType<typeof previewPage.handler>> = await ctx.runQuery(previewPage, { cursor });
      for (const link of page.links.filter((item) => !item.wanted.includes(key as DiscordRoleKey))) {
        checked++;
        const request = { guildId: settings.guildId, userId: link.discordId, botToken: settings.botToken };
        let held = await memberRoles(request);
        for (let attempt = 0; !held.ok && held.status === 429 && attempt < 3; attempt++) {
          const waitMs = Math.max(held.retryAfterMs ?? 0, 1_000);
          await Bun.sleep(waitMs);
          held = await memberRoles(request);
        }
        if (!held.ok) { if (held.code !== 10007) unread.push({ discordId: link.discordId, error: roleFailure(held) }); continue; }
        if (held.data.includes(roleId)) wouldLose.push({ discordId: link.discordId, username: link.username });
      }
      cursor = page.cursor;
    } while (cursor !== null);
    return { key, checked, wouldLose, unread };
  },
});
