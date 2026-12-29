import { and, desc, inArray, isNull } from "drizzle-orm";
import { t } from "elysia";
import { auditAreaActions, auditAreas } from "../../../packages/shared/src/lib/gogo";
import { after, cursorKey, pageLimit, paginationOpts, toPage } from "../../db/paginate";
import { gogoActions, gogoAudit as log, gogoChannels, gogoFacts } from "../../db/schema/gogo";
import { ApiError, query } from "../../functions";
import { literals } from "../../literals";
import { requirePermission } from "../access/permissions";
import { accountNames, discordNames } from "./names";

/** Resolve current subject names for the page. Deleted facts never leave a copy of their text in the log. */
export const auditLog = query({
  args: t.Object({ paginationOpts, area: t.Optional(literals(auditAreas)) }),
  handler: async (ctx, { paginationOpts: { cursor, numItems }, area = "all" }) => {
    await requirePermission(ctx, "gogo.manage");
    const key = cursorKey(cursor);
    if (key && (key.length !== 3 || typeof key[0] !== "number" || typeof key[1] !== "number" || typeof key[2] !== "string")) {
      throw new ApiError("INVALID_ARGUMENT", "Halaman ini tidak dikenali. Muat ulang halaman.", 400);
    }
    const actions = area === "all" ? null : gogoActions.filter((action) => auditAreaActions[area].includes(action));
    const rows = await ctx.db.select().from(log).where(and(
      actions ? inArray(log.action, actions) : undefined,
      key ? after([log.at, log.creationTime, log.id], key, "desc") : undefined,
    )).orderBy(desc(log.at), desc(log.creationTime), desc(log.id)).limit(pageLimit(numItems));
    const result = toPage(rows, numItems, (row) => [row.at, row.creationTime, row.id]);
    const factIds = result.page.filter((row) => row.action.startsWith("fact")).map((row) => row.target);
    const channelIds = result.page.filter((row) => row.action === "channelChanged").map((row) => row.target);
    const facts = await ctx.db.select({ id: gogoFacts.id, text: gogoFacts.text }).from(gogoFacts)
      .where(and(inArray(gogoFacts.id, factIds), isNull(gogoFacts.deletedAt)));
    const channels = await ctx.db.select({ id: gogoChannels.channelId, name: gogoChannels.name }).from(gogoChannels)
      .where(inArray(gogoChannels.channelId, channelIds));
    const texts = new Map(facts.map((row) => [row.id, row.text]));
    const names = new Map(channels.map((row) => [row.id, row.name]));
    const discordName = discordNames(ctx), accountName = accountNames(ctx);
    return {
      ...result,
      page: await Promise.all(result.page.map(async (row) => {
        let subject: string | null = null;
        if (row.action.startsWith("fact")) subject = texts.get(row.target) ?? null;
        else if (row.action.startsWith("teacher")) subject = await discordName(row.target);
        else if (row.action === "channelChanged") subject = names.get(row.target) ?? null;
        return {
          _id: row.id, at: row.at, via: row.via, action: row.action, target: row.target, detail: row.detail ?? null, subject,
          actor: row.actorId ? await accountName(row.actorId) : null,
          discord: row.discordId ? { id: row.discordId, name: await discordName(row.discordId) } : null,
        };
      })),
    };
  },
});
