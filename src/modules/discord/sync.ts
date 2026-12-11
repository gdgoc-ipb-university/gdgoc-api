import { eq } from "drizzle-orm";
import { t } from "elysia";
import { wantedRoleKeys } from "../../../packages/shared/src/lib/discord-roles";
import { discordLinks } from "../../db/schema/discord";
import { mutation, type MutationCtx, query, type QueryCtx, runMutation, runQuery } from "../../functions";
import type { JobHandler } from "../../jobs/handlers";
import { applyRoles, outcome, roleSettings } from "./apply-roles";
import { linkOf } from "./linking";
import { scheduleRoleRemoval } from "./links";
import { roleFactsOf } from "./role-facts";

/** Changes coalesce. A retry keeps Discord's requested delay unless staff explicitly ask for a sync now. */
export async function requestRoleSync(ctx: MutationCtx, link: typeof discordLinks.$inferSelect, { delayMs = 0, now = false } = {}) {
  if (link.joinStatus !== "joined" || !roleSettings(ctx.config)) return false;
  const queue = "discordRoles.sync";
  const job = link.roleJobId && await ctx.scheduler.details(queue, link.roleJobId);
  if (job && job.state === "inProgress") {
    if (!link.roleRerun) await ctx.db.update(discordLinks).set({ roleRerun: true }).where(eq(discordLinks.id, link.id));
    return false;
  }
  if (job && job.state === "pending") {
    if ((job.data.attempt && !now) || job.scheduledTime <= Date.now() + delayMs) return false;
    await ctx.scheduler.cancel(queue, job.id);
  }
  const roleJobId = await ctx.scheduler.runAfter(delayMs, queue, { linkId: link.id, attempt: 0 });
  await ctx.db.update(discordLinks).set({ roleJobId, roleRerun: null }).where(eq(discordLinks.id, link.id));
  return true;
}

/** Account changes and team changes send one job for each affected owner from the same transaction. */
const syncRolesOf = mutation({
  internal: true, args: t.Object({ ownerId: t.String() }),
  handler: async (ctx, { ownerId }) => {
    const link = await linkOf(ctx, ownerId);
    if (link) await requestRoleSync(ctx, link);
  },
});
export const syncOwner: JobHandler = (ctx, data) => runMutation(ctx, null, syncRolesOf, data);

export async function wantedFor(ctx: QueryCtx, ownerId: string) {
  const facts = await roleFactsOf(ctx, ownerId);
  return facts ? wantedRoleKeys(facts) : [];
}

const syncTarget = query({
  internal: true, args: t.Object({ linkId: t.String(), jobId: t.String() }),
  handler: async (ctx, { linkId, jobId }) => {
    const [link] = await ctx.db.select().from(discordLinks).where(eq(discordLinks.id, linkId));
    if (!link || link.roleJobId !== jobId || link.joinStatus !== "joined") return null;
    return { discordId: link.discordId, wanted: await wantedFor(ctx, link.ownerId) };
  },
});

const recordSync = mutation({
  internal: true, args: t.Object({ linkId: t.String(), jobId: t.String(), discordId: t.String(), attempt: t.Number(), outcome }),
  handler: async (ctx, { linkId, jobId, discordId, attempt, outcome }) => {
    const [link] = await ctx.db.select().from(discordLinks).where(eq(discordLinks.id, linkId));
    if (!link) {
      // Unlinked mid-sync, perhaps after removal already ran.
      if ("roles" in outcome && outcome.roles?.length) await scheduleRoleRemoval(ctx, discordId);
      return;
    }
    if (link.roleJobId !== jobId) return;
    const roles = "roles" in outcome && outcome.roles ? { roles: outcome.roles } : {};
    const where = eq(discordLinks.id, linkId);
    if (outcome.kind === "retry") {
      const roleJobId = await ctx.scheduler.runAfter(outcome.delayMs, "discordRoles.sync", { linkId, attempt: attempt + 1 });
      await ctx.db.update(discordLinks).set({ ...roles, roleError: outcome.error, roleJobId, roleRerun: null }).where(where);
      return;
    }
    const now = Date.now();
    const result = outcome.kind === "synced" ? { roles: outcome.roles, rolesSyncedAt: now, lastSyncedAt: now, roleError: null }
      : outcome.kind === "failed" ? { ...roles, rolesSyncedAt: now, roleError: outcome.error } : {};
    const roleJobId = link.roleRerun && outcome.kind !== "off" ? await ctx.scheduler.runAfter(0, "discordRoles.sync", { linkId, attempt: 0 }) : null;
    await ctx.db.update(discordLinks).set({ ...result, roleJobId, roleRerun: null }).where(where);
  },
});

export const sync: JobHandler = async (ctx, { linkId, attempt }) => {
  const { jobId } = ctx;
  if (!jobId || typeof linkId !== "string" || typeof attempt !== "number") throw new Error("Invalid discordRoles.sync job");
  const target = await runQuery(ctx, null, syncTarget, { linkId, jobId });
  if (!target) return;
  const settings = roleSettings(ctx.config);
  const result = settings ? await applyRoles(settings, target.discordId, target.wanted, attempt) : { kind: "off" as const };
  await runMutation(ctx, null, recordSync, { linkId, jobId, discordId: target.discordId, attempt, outcome: result });
};
