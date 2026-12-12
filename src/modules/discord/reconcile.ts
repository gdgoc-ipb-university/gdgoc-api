import { and, eq, getTableColumns, gt, isNull, or } from "drizzle-orm";
import { t } from "elysia";
import { authAccount } from "../../db/schema/auth";
import { discordLinks as links, discordRoleRemovals as removals } from "../../db/schema/discord";
import { mutation, type MutationCtx, type QueryCtx, runMutation } from "../../functions";
import type { JobHandler } from "../../jobs/handlers";
import { roleSettings } from "./apply-roles";
import { matchesProvider, recordLink } from "./linking";
import { removeLink } from "./links";
import { requestRoleSync } from "./sync";

export const reconcilePage = 20;
export const reconcileSpacingMs = 1000;
const reconcileRemovals = 200;
export const cursor = t.Object({ creationTime: t.Number(), id: t.String() });

/** Page in creation order, breaking ties on the primary key even when the preceding row has disappeared. */
export async function linkPage(ctx: QueryCtx, after?: { creationTime: number; id: string } | null) {
  const rows = await ctx.db.select({ ...getTableColumns(links), providerAccountId: authAccount.accountId }).from(links)
    .leftJoin(authAccount, matchesProvider).where(after ? or(
      gt(links.creationTime, after.creationTime),
      and(eq(links.creationTime, after.creationTime), gt(links.id, after.id)),
    ) : undefined).orderBy(links.creationTime, links.id).limit(reconcilePage + 1);
  const page = rows.slice(0, reconcilePage);
  const last = page.at(-1)!;
  return { page, next: rows.length > reconcilePage ? { creationTime: last.creationTime, id: last.id } : null };
}

/** Retry unresolved removals once per day without replacing a scheduled retry. */
async function retryRemovals(ctx: MutationCtx) {
  let delay = 0;
  const rows = await ctx.db.select().from(removals).orderBy(removals.requestedAt, removals.id).limit(reconcileRemovals);
  for (const row of rows) {
    const state = row.jobId && await ctx.scheduler.state("discordRoles.removeRoles", row.jobId);
    if (state === "pending" || state === "inProgress") continue;
    const jobId = await ctx.scheduler.runAfter(delay, "discordRoles.removeRoles", { removalId: row.id, requestedAt: row.requestedAt, attempt: 0 });
    await ctx.db.update(removals).set({ jobId }).where(eq(removals.id, row.id));
    delay += reconcileSpacingMs;
  }
  return delay;
}

/** Better Auth's after hooks run after commit. Repair missed creates even with the role map unset. */
async function repairAccounts(ctx: MutationCtx, after?: string) {
  const rows = await ctx.db.select({ userId: authAccount.userId, accountId: authAccount.accountId, id: authAccount.id }).from(authAccount)
    .leftJoin(links, eq(links.ownerId, authAccount.userId))
    .where(and(eq(authAccount.providerId, "discord"), isNull(links.id), after ? gt(authAccount.id, after) : undefined))
    .orderBy(authAccount.id).limit(reconcilePage + 1);
  for (const [i, row] of rows.slice(0, reconcilePage).entries()) {
    await recordLink(ctx, row.userId, row.accountId, i * reconcileSpacingMs);
  }
  if (rows.length > reconcilePage) {
    await ctx.scheduler.runAfter(reconcilePage * reconcileSpacingMs, "discordRoles.reconcile", { afterAccount: rows[reconcilePage - 1]!.id });
  }
}

/** The 21:07 UTC cron and its continuations. Discord calls run in separate jobs with their own retry budgets. */
const page = mutation({
  internal: true, args: t.Object({ cursor: t.Optional(cursor), afterAccount: t.Optional(t.String()) }),
  handler: async (ctx, { cursor, afterAccount }) => {
    if (!ctx.config.discord) return;
    if (afterAccount) return repairAccounts(ctx, afterAccount);
    let delayMs = !cursor && roleSettings(ctx.config) ? await retryRemovals(ctx) : 0;
    const { page, next } = await linkPage(ctx, cursor);
    for (const link of page) {
      if (link.providerAccountId === null) await removeLink(ctx, link.ownerId);
      else if (await requestRoleSync(ctx, link, { delayMs })) delayMs += reconcileSpacingMs;
    }
    if (next) await ctx.scheduler.runAfter(delayMs, "discordRoles.reconcile", { cursor: next });
    else await repairAccounts(ctx);
  },
});

export const reconcile: JobHandler = (ctx, data) => runMutation(ctx, null, page, data);
