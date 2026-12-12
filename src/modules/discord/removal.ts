import { eq } from "drizzle-orm";
import { t } from "elysia";
import { discordLinks, discordRoleRemovals } from "../../db/schema/discord";
import { mutation, query, type QueryCtx, runMutation, runQuery } from "../../functions";
import type { JobHandler } from "../../jobs/handlers";
import { applyRoles, notInServer, outcome, roleSettings } from "./apply-roles";
import { currentLinks } from "./linking";
import { requestRoleSync } from "./sync";

const target = { removalId: t.String(), requestedAt: t.Number(), jobId: t.String() };

async function pending(ctx: QueryCtx, removalId: string, requestedAt: number, jobId: string) {
  const [removal] = await ctx.db.select().from(discordRoleRemovals).where(eq(discordRoleRemovals.id, removalId));
  if (removal?.requestedAt !== requestedAt || removal.jobId !== jobId) return null;
  const [link] = await currentLinks(ctx).where(eq(discordLinks.discordId, removal.discordId));
  return { removal, relinked: link?.joinStatus === "joined" ? link : null };
}

const removalTarget = query({
  internal: true, args: t.Object(target),
  handler: (ctx, { removalId, requestedAt, jobId }) => pending(ctx, removalId, requestedAt, jobId),
});

/** Only the latest removal records. A link that joined during removal gets a fresh sync. */
const recordRemoval = mutation({
  internal: true, args: t.Object({ ...target, attempt: t.Number(), outcome }),
  handler: async (ctx, { removalId, requestedAt, jobId, attempt, outcome }) => {
    const current = await pending(ctx, removalId, requestedAt, jobId);
    if (!current) return;
    const { relinked, removal } = current;
    const where = eq(discordRoleRemovals.id, removalId);
    if (relinked || outcome.kind === "synced" || (outcome.kind === "failed" && outcome.error === notInServer)) {
      await ctx.db.delete(discordRoleRemovals).where(where);
      if (relinked) await requestRoleSync(ctx, relinked);
      return;
    }
    if (outcome.kind === "off") {
      const { problem } = ctx.config.discordRoles;
      if (problem) await ctx.db.update(discordRoleRemovals).set({ lastError: problem, jobId: null }).where(where);
      else await ctx.db.delete(discordRoleRemovals).where(where);
      return;
    }
    const next = outcome.kind === "retry" ? await ctx.scheduler.runAfter(outcome.delayMs, "discordRoles.removeRoles", { removalId, requestedAt, attempt: attempt + 1 }) : null;
    await ctx.db.update(discordRoleRemovals).set({ attempts: removal.attempts + 1, lastError: outcome.error, jobId: next }).where(where);
  },
});

export const removeRoles: JobHandler = async (ctx, { removalId, requestedAt, attempt }) => {
  const { jobId } = ctx;
  if (!jobId || typeof removalId !== "string" || typeof requestedAt !== "number" || typeof attempt !== "number") throw new Error("Invalid Discord role removal");
  const args = { removalId, requestedAt, jobId };
  const current = await runQuery(ctx, null, removalTarget, args);
  if (!current) return;
  const settings = roleSettings(ctx.config);
  const result = current.relinked ? { kind: "synced" as const, roles: [] }
    : settings ? await applyRoles(settings, current.removal.discordId, [], attempt) : { kind: "off" as const };
  await runMutation(ctx, null, recordRemoval, { ...args, attempt, outcome: result });
};
