import { and, eq, getTableColumns } from "drizzle-orm";
import { t } from "elysia";
import { linkTriesAvailable, nextLinkTryIn } from "../../../packages/shared/src/lib/discord";
import type { DiscordLinking } from "../../auth/server";
import { authAccount } from "../../db/schema/auth";
import { discordLinks, discordLinkTries } from "../../db/schema/discord";
import { unique } from "../../db/unique";
import { ApiError, type FunctionDeps, mutation, type MutationCtx, query, type QueryCtx, runMutation, runQuery } from "../../functions";
import { accountAccess, unauthenticated } from "../access/permissions";
import { removeLink } from "./links";

export const notSetUp = "Discord belum disiapkan pengurus.";
export const deactivated = "Akun ini sedang dinonaktifkan. Hubungi admin GDGoC IPB.";
const alreadyLinked = "Akunmu sudah terhubung ke Discord. Putuskan dulu sebelum menghubungkan akun lain.";
const taken = "Akun Discord ini sudah terhubung ke akun member lain.";
const userArgs = t.Object({ userId: t.String() });
const accountArgs = t.Object({ userId: t.String(), accountId: t.String() });

// A missed after-commit unlink can leave a row until the next reconcile. It no longer authorizes Discord work.
export const matchesProvider = and(
  eq(authAccount.providerId, "discord"), eq(authAccount.userId, discordLinks.ownerId), eq(authAccount.accountId, discordLinks.discordId),
);

export function currentLinks({ db }: QueryCtx) {
  return db.select(getTableColumns(discordLinks)).from(discordLinks).innerJoin(authAccount, matchesProvider);
}

export async function currentLinkOf(ctx: QueryCtx, ownerId: string) {
  return unique(await currentLinks(ctx).where(eq(discordLinks.ownerId, ownerId)).limit(2), "Discord link for owner");
}

// Hook checks and the member's unlink control must still see a stale row.
export async function linkOf({ db }: QueryCtx, ownerId: string) {
  return unique(await db.select().from(discordLinks).where(eq(discordLinks.ownerId, ownerId)).limit(2), "Discord link for owner");
}

export async function discordAccount({ db }: QueryCtx, userId: string) {
  return unique(await db.select({ accountId: authAccount.accountId }).from(authAccount)
    .where(and(eq(authAccount.userId, userId), eq(authAccount.providerId, "discord"))).limit(2), "Discord account for owner");
}

async function linkProblemOf(ctx: QueryCtx, userId: string) {
  if (!ctx.config.discord) return notSetUp;
  const access = await accountAccess(ctx, userId);
  if (!access?.user.emailVerified) return unauthenticated().message;
  if (!access.active) return deactivated;
  if (await linkOf(ctx, userId) || await discordAccount(ctx, userId)) return alreadyLinked;
  return null;
}

export const linkProblem = query({
  internal: true, args: userArgs,
  handler: (ctx, { userId }) => linkProblemOf(ctx, userId),
});

// Starts are limited by account. Rejected attempts cost nothing and other members on the same IP have their own bucket.
export const startLink = mutation({
  internal: true, args: userArgs,
  handler: async (ctx, { userId }) => {
    const problem = await linkProblemOf(ctx, userId);
    if (problem) return problem;
    const now = Date.now();
    const bucket = unique(await ctx.db.select().from(discordLinkTries).where(eq(discordLinkTries.ownerId, userId)).limit(2), "Discord link bucket");
    const available = linkTriesAvailable(bucket, now);
    if (available < 1) return { retryAfterMs: nextLinkTryIn(available) };
    const fields = { tokens: available - 1, tokensAt: now };
    if (bucket) await ctx.db.update(discordLinkTries).set(fields).where(eq(discordLinkTries.id, bucket.id));
    else await ctx.db.insert(discordLinkTries).values({ ownerId: userId, ...fields });
    return null;
  },
});

const refusal = query({
  internal: true, args: accountArgs,
  handler: async (ctx, { userId, accountId }) => {
    const problem = await linkProblemOf(ctx, userId);
    if (problem) return problem;
    const [held] = await ctx.db.select({ id: discordLinks.id }).from(discordLinks).where(eq(discordLinks.discordId, accountId)).limit(1);
    return held ? taken : null;
  },
});

/** Recheck the provider row after commit. A delayed callback must never recreate a link the owner removed. */
export async function recordLink(ctx: MutationCtx, userId: string, accountId: string, delayMs = 0) {
  if ((await discordAccount(ctx, userId))?.accountId !== accountId) return;
  const mine = await linkOf(ctx, userId);
  if (mine?.discordId === accountId) return;
  if (mine) throw new ApiError("DISCORD_LINKED", alreadyLinked, 409);
  const [holder] = await ctx.db.select({ id: discordLinks.id }).from(discordLinks).where(eq(discordLinks.discordId, accountId)).limit(1);
  if (holder) throw new ApiError("DISCORD_TAKEN", taken, 409);
  const [link] = await ctx.db.insert(discordLinks).values({
    ownerId: userId, discordId: accountId, linkedAt: Date.now(), joinStatus: "pending", attempts: 0,
  }).returning({ id: discordLinks.id });
  await ctx.scheduler.runAfter(delayMs, "discord.join", { linkId: link.id, attempt: 0 });
}

const linked = mutation({
  internal: true, args: accountArgs,
  handler: (ctx, { userId, accountId }) => recordLink(ctx, userId, accountId),
});
const unlinked = mutation({
  internal: true, args: accountArgs,
  handler: async (ctx, { userId, accountId }) => {
    if ((await discordAccount(ctx, userId))?.accountId === accountId) return;
    if ((await linkOf(ctx, userId))?.discordId === accountId) await removeLink(ctx, userId);
  },
});

export function discordLinking(deps: FunctionDeps): DiscordLinking {
  return {
    check: (userId) => runMutation(deps, null, startLink, { userId }),
    handlers: {
      refusal: ({ userId, accountId }) => runQuery(deps, null, refusal, { userId, accountId }),
      linked: ({ userId, accountId }) => runMutation(deps, null, linked, { userId, accountId }),
      unlinked: ({ userId, accountId }) => runMutation(deps, null, unlinked, { userId, accountId }),
    },
  };
}
