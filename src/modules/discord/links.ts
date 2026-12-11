import { eq } from "drizzle-orm";
import { discordLinks, discordRoleRemovals } from "../../db/schema/discord";
import type { MutationCtx } from "../../functions";

/**
 * Asks for the roles the site manages to come off a Discord account that is no longer linked. One row per account keeps
 * the latest request: a newer one replaces a removal still waiting. While DISCORD_ROLE_IDS is malformed the row keeps
 * the problem and no job runs; with Discord or the role map unset there is nothing to remove. From convex/discordLinks.ts;
 * the removal itself comes with #13.
 */
export async function scheduleRoleRemoval({ db, config, scheduler }: MutationCtx, discordId: string) {
  const { map, problem } = config.discordRoles;
  if (!config.discord || (!map && !problem)) return;
  const requestedAt = Date.now();
  const [pending] = await db.select().from(discordRoleRemovals).where(eq(discordRoleRemovals.discordId, discordId));
  const [removal] = pending ? [pending] : await db.insert(discordRoleRemovals).values({ discordId, requestedAt, attempts: 0 }).returning();
  if (pending?.jobId && await scheduler.state("discordRoles.removeRoles", pending.jobId) === "pending") await scheduler.cancel("discordRoles.removeRoles", pending.jobId);
  const jobId = map ? await scheduler.runAfter(0, "discordRoles.removeRoles", { removalId: removal!.id, requestedAt, attempt: 0 }) : null;
  await db.update(discordRoleRemovals).set({ requestedAt, jobId, ...(problem ? { lastError: problem } : {}) }).where(eq(discordRoleRemovals.id, removal!.id));
}

/**
 * Removes a member's link, if any, and returns how many rows went. A join or role sync still scheduled finds no link and
 * stops. The member stays in the server, but the roles the site manages come off (gdgoc-web#243).
 */
export async function removeLink(ctx: MutationCtx, ownerId: string) {
  const [link] = await ctx.db.delete(discordLinks).where(eq(discordLinks.ownerId, ownerId)).returning({ discordId: discordLinks.discordId });
  if (!link) return 0;
  await scheduleRoleRemoval(ctx, link.discordId);
  return 1;
}
