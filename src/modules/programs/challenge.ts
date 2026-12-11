import { and, count, eq, sql } from "drizzle-orm";
import { flagMatches, flagPointsFor, flagPointsOf, nextTryAt, triesAvailable } from "../../../packages/shared/src/lib/flag-task";
import { assignmentFlags, type assignments, flagAttempts, flagSolves } from "../../db/schema/programs";
import { unique } from "../../db/unique";
import { type MutationCtx, type QueryCtx } from "../../functions";
import { requestBoardRebuild } from "../flags/board";

type Assignment = typeof assignments.$inferSelect;
const pointsOf = ({ maxPoints, minPoints, decrement }: Assignment) =>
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

export async function notifyChallenge({ db }: MutationCtx, id: string) {
  const notice = JSON.stringify({ topic: `challenge:${id}`, queries: ["assignments.get"] });
  await db.execute(sql`select pg_notify('live', ${notice})`);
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
  await requestBoardRebuild(ctx);
  await notifyChallenge(ctx, assignment.id);
  return { ok: true, points, place, solvedAt: now };
}
