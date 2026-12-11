import { between, desc, eq, inArray, sql } from "drizzle-orm";
import { Elysia, t } from "elysia";
import { shortName } from "../../../packages/shared/src/lib/bogor-run/leaderboard";
import { DEFAULT_PAGE_SIZE, pageSizes, pageSlice } from "../../../packages/shared/src/lib/member-table";
import { memberProfiles } from "../../db/schema/members";
import { assignments, flagAttempts, flagBoard, flagBoardRanks, flagBoardState, flagSolves, flagTaskStats } from "../../db/schema/programs";
import { nameSearch } from "../../db/search";
import { unique } from "../../db/unique";
import { mutation, query, type QueryCtx } from "../../functions";
import { type RouteDeps, serve } from "../../routes";
import { requireMember, requirePermission } from "../access/permissions";
import { notifyChallenge, solvesOf } from "./challenge";

const BOARD_PAGE = 500;

type BoardSolve = Pick<typeof flagSolves.$inferSelect, "assignmentId" | "ownerId" | "points" | "solvedAt">;
export type RankedPlayer = { ownerId: string; rank: number; name: string; points: number; tasks: number; firstBloods: number; reachedAt: number };

/**
 * The Challenge board's ranking (#240): members by their total locked points from flag tasks. A tie goes to whoever reached
 * the total first, the time of their last solve that added points. A solver without a name (deactivated or gone) is left
 * off, and first blood passes to the next solver still shown.
 */
export function rankSolves(solves: readonly BoardSolve[], names: ReadonlyMap<string, string | null>) {
  const sorted = [...solves].sort((a, b) => a.solvedAt - b.solvedAt);
  const totals = new Map<string, { points: number; tasks: number; firstBloods: number; reachedAt: number }>();
  const blooded = new Set<string>();
  for (const solve of sorted) {
    if (!names.get(solve.ownerId)) continue;
    const row = totals.get(solve.ownerId) ?? { points: 0, tasks: 0, firstBloods: 0, reachedAt: solve.solvedAt };
    row.points += solve.points; row.tasks++;
    if (solve.points > 0) row.reachedAt = solve.solvedAt;
    if (!blooded.has(solve.assignmentId)) { blooded.add(solve.assignmentId); row.firstBloods++; }
    totals.set(solve.ownerId, row);
  }
  const ranked: RankedPlayer[] = [...totals].sort(([, a], [, b]) => b.points - a.points || a.reachedAt - b.reachedAt)
    .map(([ownerId, row], index) => ({ ownerId, rank: index + 1, name: names.get(ownerId)!, ...row }));
  return { ranked, solves: ranked.reduce((sum, row) => sum + row.tasks, 0) };
}

/** A page size the board accepts: one the shared pager offers, else its default. */
const pageSizeOf = (size: number | undefined) => (pageSizes as readonly number[]).includes(size ?? 0) ? size! : DEFAULT_PAGE_SIZE;

/** What a member gets from the board: one page of names and totals, their own row marked, never an account ID. */
function boardView(rows: readonly RankedPlayer[], page: number, pageSize: number, players: number, solves: number, you: { rank: number; points: number; tasks: number } | null, userId: string) {
  return {
    entries: rows.map((row) => ({ rank: row.rank, name: row.name, points: row.points, tasks: row.tasks, firstBloods: row.firstBloods, reachedAt: row.reachedAt, you: row.ownerId === userId })),
    you: you && { ...you, page: Math.ceil(you.rank / pageSize) },
    page, pageSize, pages: Math.max(1, Math.ceil(players / pageSize)), stats: { players, solves },
  };
}

/**
 * The Challenge board on Papan skor (#240), one page at a time (#624). Members read the board the rebuild stored: the
 * page's rank rows by index, their own row and the counts, rerun only when those rows change. Before the first rebuild,
 * it is ranked here from every solve, as it was before, so a deploy never shows an empty board.
 */
export const board = query({
  args: t.Object({ page: t.Optional(t.Number()), pageSize: t.Optional(t.Number()) }),
  handler: async (ctx, args) => {
    const { user } = await requireMember(ctx);
    const pageSize = pageSizeOf(args.pageSize);
    const page = Math.max(1, Math.floor(args.page ?? 1));
    const [first, last] = [(page - 1) * pageSize + 1, page * pageSize];
    const [stored] = await ctx.db.select().from(flagBoard).limit(1);
    if (stored) {
      const rows = await ctx.db.select().from(flagBoardRanks).where(between(flagBoardRanks.rank, first, last)).orderBy(flagBoardRanks.rank);
      const mine = unique(await ctx.db.select().from(flagBoardRanks).where(eq(flagBoardRanks.ownerId, user.id)).limit(2), "board rank for owner");
      return boardView(rows, page, pageSize, stored.players, stored.solves, mine && { rank: mine.rank, points: mine.points, tasks: mine.tasks }, user.id);
    }
    const { rows, names } = await boardInputs(ctx);
    const { ranked, solves: count } = rankSolves(rows, names);
    const you = ranked.find((row) => row.ownerId === user.id);
    return boardView(ranked.slice(first - 1, last), page, pageSize, ranked.length, count, you ? { rank: you.rank, points: you.points, tasks: you.tasks } : null, user.id);
  },
});

async function boardInputs({ db }: QueryCtx) {
  const rows = await db.select({
    assignmentId: flagSolves.assignmentId, ownerId: flagSolves.ownerId, points: flagSolves.points, solvedAt: flagSolves.solvedAt,
    name: memberProfiles.fullName, disabled: memberProfiles.deactivatedAt,
  }).from(flagSolves).leftJoin(memberProfiles, eq(memberProfiles.ownerId, flagSolves.ownerId))
    .orderBy(flagSolves.solvedAt, flagSolves.place, flagSolves.id);
  const names = new Map(rows.map((row) => [row.ownerId, row.name && !row.disabled ? shortName(row.name) : null]));
  return { rows, names };
}

/** Each task's solve count and first blood, the earliest solver with a name, from every solve (#626). */
export function taskStats(solves: readonly BoardSolve[], names: ReadonlyMap<string, string | null>) {
  const tasks = new Map<string, { solves: number; firstBlood: { ownerId: string; name: string } | null }>();
  for (const solve of [...solves].sort((a, b) => a.solvedAt - b.solvedAt)) {
    const row = tasks.get(solve.assignmentId) ?? { solves: 0, firstBlood: null };
    row.solves++;
    const name = names.get(solve.ownerId);
    if (!row.firstBlood && name) row.firstBlood = { ownerId: solve.ownerId, name };
    tasks.set(solve.assignmentId, row);
  }
  return tasks;
}

// Each read sees a single snapshot. Replace the derived rows and release the next scheduled
// rebuild together, so a failed job never exposes half a board or forgets its pending request.
export const rebuildBoard = mutation({
  internal: true,
  args: t.Object({}),
  handler: async (ctx) => {
    const { db } = ctx;
    const { rows, names } = await boardInputs(ctx);
    const { ranked, solves } = rankSolves(rows, names);
    const tasks = Array.from(taskStats(rows, names), ([assignmentId, stats]) => ({ assignmentId, ...stats }));
    const old = await db.delete(flagTaskStats).returning({ id: flagTaskStats.assignmentId });
    await db.delete(flagBoardRanks);
    await db.delete(flagBoard);
    for (let i = 0; i < ranked.length; i += BOARD_PAGE) await db.insert(flagBoardRanks).values(ranked.slice(i, i + BOARD_PAGE));
    for (let i = 0; i < tasks.length; i += BOARD_PAGE) await db.insert(flagTaskStats).values(tasks.slice(i, i + BOARD_PAGE));
    await db.insert(flagBoard).values({ players: ranked.length, solves, builtAt: Date.now() });
    await db.update(flagBoardState).set({ pendingAt: null });
    const notice = JSON.stringify({ topic: "board:challenge", queries: ["flags.board"] });
    await db.execute(sql`select pg_notify('live', ${notice})`);
    for (const id of new Set([...old.map((row) => row.id), ...tasks.map((row) => row.assignmentId)])) await notifyChallenge(ctx, id);
    return null;
  },
});

export const solves = query({
  args: t.Object({ id: t.String(), search: t.String(), page: t.Number(), pageSize: t.Number() }),
  handler: async (ctx, { id, search, page, pageSize }) => {
    await requirePermission(ctx, "assignments.review");
    const [assignment] = await ctx.db.select().from(assignments).where(eq(assignments.id, id));
    if (!assignment || assignment.kind !== "flag") return null;
    const [all, attempts] = await Promise.all([
      solvesOf(ctx, id),
      ctx.db.select().from(flagAttempts).where(eq(flagAttempts.assignmentId, id)),
    ]);
    const wrong = new Map(attempts.map((row) => [row.ownerId, row.wrong]));
    const term = search.trim().slice(0, 80);
    const lookup = nameSearch(term);
    const named = term ? new Set<string>() : null;
    if (named && lookup) {
      const { match, rank } = lookup(memberProfiles.fullName);
      const results = await ctx.db.select({ id: memberProfiles.ownerId }).from(memberProfiles)
        .where(match).orderBy(desc(rank), desc(memberProfiles.creationTime), desc(memberProfiles.id)).limit(256);
      for (const { id } of results) named.add(id);
    }
    const matching = all.map((solve, index) => ({ solve, order: index + 1 })).filter(({ solve }) => !named || named.has(solve.ownerId));
    const slice = pageSlice(matching.length, page, pageSize);
    const shown = matching.slice(slice.start, slice.end);
    const people = await ctx.db.select({ id: memberProfiles.ownerId, fullName: memberProfiles.fullName, deactivatedAt: memberProfiles.deactivatedAt })
      .from(memberProfiles).where(inArray(memberProfiles.ownerId, shown.map(({ solve }) => solve.ownerId)));
    const profiles = new Map(people.map((row) => [row.id, row]));
    return {
      rows: shown.map(({ solve, order }) => {
        const profile = profiles.get(solve.ownerId);
        return { order, name: profile?.fullName ?? "Member", inactive: Boolean(profile?.deactivatedAt), solvedAt: solve.solvedAt, points: solve.points, wrong: wrong.get(solve.ownerId) ?? 0 };
      }),
      total: matching.length, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount,
      solved: all.length, wrong: attempts.reduce((sum, row) => sum + row.wrong, 0), wrongMembers: attempts.length,
    };
  },
});

const detail = { tags: ["Challenge"] };
export const flagsRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/flags" })
  .post("/board", serve(deps, board), { body: board.args, detail })
  .post("/solves", serve(deps, solves), { body: solves.args, detail });
