import { and, count, eq, isNull, sql, type SQL } from "drizzle-orm";
import { flagMatches, flagPointsFor, flagPointsOf, nextTryAt, triesAvailable } from "../../../packages/shared/src/lib/flag-task";
import { shortName } from "../../../packages/shared/src/lib/bogor-run/leaderboard";
import { memberProfiles } from "../../db/schema/members";
import { assignmentFlags, type assignments, flagAttempts, flagSolves, flagTaskStats } from "../../db/schema/programs";
import { unique } from "../../db/unique";
import { type MutationCtx, type QueryCtx } from "../../functions";
import { isFlagHunterTask } from "../discord/role-facts";
import { requestBoardRebuild } from "../flags/board";

type Assignment = typeof assignments.$inferSelect;
export const pointsOf = ({ maxPoints, minPoints, decrement }: Assignment) =>
  flagPointsOf({ maxPoints: maxPoints ?? undefined, minPoints: minPoints ?? undefined, decrement: decrement ?? undefined });

/** What a member's flag got: a solve with its locked points, or a refusal that still had to be written (#240). */
export type FlagResult =
  | { ok: true; points: number; place: number; solvedAt: number }
  | { ok: false; code: "WRONG"; message: string; triesLeft: number }
  | { ok: false; code: "LIMITED"; message: string; retryAt: number };

// The answer lives separately from the assignment. Only staff editing a task may read this value.
export async function flagOf({ db }: QueryCtx, id: string) {
  return unique(await db.select().from(assignmentFlags).where(eq(assignmentFlags.assignmentId, id)).limit(2), "assignment flag");
}

export function solvesOf({ db }: QueryCtx, id: string) {
  return db.select().from(flagSolves).where(eq(flagSolves.assignmentId, id)).orderBy(flagSolves.solvedAt, flagSolves.place, flagSolves.id);
}

export async function solveOf({ db }: QueryCtx, id: string, ownerId: string) {
  return unique(await db.select().from(flagSolves).where(and(eq(flagSolves.assignmentId, id), eq(flagSolves.ownerId, ownerId))).limit(2), "member solve");
}

async function attemptsOf({ db }: QueryCtx, id: string, ownerId: string) {
  return unique(await db.select().from(flagAttempts).where(and(eq(flagAttempts.assignmentId, id), eq(flagAttempts.ownerId, ownerId))).limit(2), "member attempts");
}

/** The same-time tie breaker is the place locked in the solve transaction. */
async function orderOf({ db }: QueryCtx, own: typeof flagSolves.$inferSelect) {
  const [{ position }] = await db.select({ position: count() }).from(flagSolves).where(and(
    eq(flagSolves.assignmentId, own.assignmentId),
    sql`(${flagSolves.solvedAt}, ${flagSolves.place}, ${flagSolves.id}) <= (${own.solvedAt}, ${own.place}, ${own.id})`,
  ));
  return position;
}

export async function flagSummary(ctx: QueryCtx, assignment: Assignment, ownerId: string) {
  const { id } = assignment;
  const stats = unique(await ctx.db.select().from(flagTaskStats).where(eq(flagTaskStats.assignmentId, id)).limit(2), "task stats");
  const points = pointsOf(assignment);
  const own = await solveOf(ctx, id, ownerId);
  const mine = own ? { points: own.points, solvedAt: own.solvedAt, order: await orderOf(ctx, own) } : null;
  let solves: number, firstBlood: { name: string; you: boolean } | null;
  if (stats) {
    // A member's own solve appears immediately, even if the board has not been rebuilt yet.
    solves = Math.max(stats.solves, mine?.order ?? 0);
    firstBlood = stats.firstBlood && { name: stats.firstBlood.name, you: stats.firstBlood.ownerId === ownerId };
  } else {
    const [total] = await ctx.db.select({ solves: count() }).from(flagSolves).where(eq(flagSolves.assignmentId, id));
    const [first] = await ctx.db.select({ id: flagSolves.ownerId, name: memberProfiles.fullName })
      .from(flagSolves).innerJoin(memberProfiles, eq(flagSolves.ownerId, memberProfiles.ownerId))
      .where(and(eq(flagSolves.assignmentId, id), isNull(memberProfiles.deactivatedAt)))
      .orderBy(flagSolves.solvedAt, flagSolves.place, flagSolves.id).limit(1);
    firstBlood = first ? { name: shortName(first.name), you: first.id === ownerId } : null;
    solves = total.solves;
  }
  const attempts = mine ? null : await attemptsOf(ctx, id, ownerId);
  return {
    ...points, pointsNow: flagPointsFor(points, solves + 1), solves, firstBlood, mine,
    nextTryAt: attempts && attempts.tokens < 1 ? nextTryAt(attempts.tokens, attempts.tokensAt) : null,
  };
}

export async function setFlag(ctx: MutationCtx, id: string, flag: string, by: string) {
  const row = await flagOf(ctx, id);
  const fields = { flag, updatedAt: Date.now(), updatedBy: by };
  if (!row) await ctx.db.insert(assignmentFlags).values({ assignmentId: id, ...fields });
  else if (row.flag !== flag) await ctx.db.update(assignmentFlags).set(fields).where(eq(assignmentFlags.id, row.id));
}

export async function removeFlagRows({ db }: MutationCtx, id: string) {
  await db.delete(assignmentFlags).where(eq(assignmentFlags.assignmentId, id));
  await db.delete(flagAttempts).where(eq(flagAttempts.assignmentId, id));
}

/** Can also be selected for a batch of changed task rows in the board transaction. */
export const challengeNotice = (id: string | SQL) =>
  sql`pg_notify('live', json_build_object('topic', 'challenge:' || ${id}::text, 'queries', array['assignments.get'])::text)`;

export async function notifyChallenge({ db }: MutationCtx, id: string) {
  await db.execute(sql`select ${challengeNotice(id)}`);
}

/**
 * Checks one flag from a member who has not solved the task. With no try left the flag is not checked at all; a wrong one
 * uses a try and is counted. A right one locks the points of the next place, the solves before it plus one, read and
 * written in this one transaction, so two members solving at once never share a place.
 */
export async function checkFlag(ctx: MutationCtx, assignment: Assignment, ownerId: string, input: string): Promise<FlagResult> {
  const now = Date.now();
  const attempts = await attemptsOf(ctx, assignment.id, ownerId);
  const available = triesAvailable(attempts, now);
  if (available < 1) return { ok: false, code: "LIMITED", message: "Terlalu banyak flag yang belum tepat. Tunggu sebentar, lalu coba lagi.", retryAt: nextTryAt(available, now) };
  const answer = await flagOf(ctx, assignment.id);
  if (!answer || !flagMatches(input, answer.flag)) {
    const bucket = { tokens: available - 1, tokensAt: now };
    if (attempts) await ctx.db.update(flagAttempts).set({ wrong: attempts.wrong + 1, lastWrongAt: now, ...bucket }).where(eq(flagAttempts.id, attempts.id));
    else await ctx.db.insert(flagAttempts).values({ assignmentId: assignment.id, ownerId, wrong: 1, lastWrongAt: now, ...bucket });
    await notifyChallenge(ctx, assignment.id);
    return { ok: false, code: "WRONG", message: "Flag belum tepat.", triesLeft: Math.floor(bucket.tokens) };
  }
  const [{ total }] = await ctx.db.select({ total: count() }).from(flagSolves).where(eq(flagSolves.assignmentId, assignment.id));
  const place = total + 1;
  const points = flagPointsFor(pointsOf(assignment), place);
  await ctx.db.insert(flagSolves).values({ assignmentId: assignment.id, ownerId, points, place, solvedAt: now });
  if (await isFlagHunterTask(ctx, assignment.id)) await ctx.scheduler.runAfter(0, "discordRoles.syncOwner", { ownerId });
  await requestBoardRebuild(ctx);
  await notifyChallenge(ctx, assignment.id);
  return { ok: true, points, place, solvedAt: now };
}
