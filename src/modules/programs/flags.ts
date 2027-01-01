import { between, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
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
import { challengeNotice, solvesOf } from "./challenge";

const BOARD_PAGE = 500;

type RankedPlayer = Pick<typeof flagBoardRanks.$inferSelect, "ownerId" | "rank" | "name" | "points" | "tasks" | "firstBloods" | "reachedAt">;
type TaskStats = Pick<typeof flagTaskStats.$inferSelect, "assignmentId" | "solves" | "firstBlood">;
type BoardInput = Pick<typeof flagSolves.$inferSelect, "assignmentId" | "ownerId" | "points" | "solvedAt" | "withTutorial"> & { fullName: string | null };

/** Read one ordered snapshot, retaining totals per player and task rather than the full solve history. */
async function boardTotals({ db }: QueryCtx) {
  const players = new Map<string, RankedPlayer>(), tasks = new Map<string, TaskStats>();
  let solves = 0;
  await db.execute(sql`declare board_inputs no scroll cursor for
    select s.assignment_id as "assignmentId", s.owner_id as "ownerId", s.points, s.solved_at as "solvedAt", s.with_tutorial as "withTutorial", p.full_name as "fullName"
    from ${flagSolves} s left join ${memberProfiles} p on p.owner_id = s.owner_id and p.deactivated_at is null
    order by s.solved_at, s.place, s.id`);
  for (;;) {
    const page = await db.execute<BoardInput>(sql`fetch forward ${sql.raw(String(BOARD_PAGE))} from board_inputs`);
    for (const row of page) {
      let task = tasks.get(row.assignmentId);
      if (!task) tasks.set(row.assignmentId, task = { assignmentId: row.assignmentId, solves: 0, firstBlood: null });
      task.solves++;
      if (row.fullName === null) continue;
      let player = players.get(row.ownerId);
      if (!player) players.set(row.ownerId, player = {
        ownerId: row.ownerId, rank: 0, name: shortName(row.fullName), points: 0, tasks: 0, firstBloods: 0, reachedAt: row.solvedAt,
      });
      player.points += row.points;
      player.tasks++;
      solves++;
      if (row.points > 0) player.reachedAt = row.solvedAt;
      // First blood is the first solve without the tutorial, and nobody's until there is one (gdgoc-web#970).
      if (!task.firstBlood && !row.withTutorial) {
        task.firstBlood = { ownerId: row.ownerId, name: player.name };
        player.firstBloods++;
      }
    }
    if (page.length < BOARD_PAGE) break;
  }
  await db.execute(sql`close board_inputs`);
  const ranked = Array.from(players.values()).sort((a, b) => b.points - a.points || a.reachedAt - b.reachedAt);
  ranked.forEach((player, i) => { player.rank = i + 1; });
  return { ranked, tasks, solves };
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
    const { ranked, solves: count } = await boardTotals(ctx);
    const you = ranked.find((row) => row.ownerId === user.id);
    return boardView(ranked.slice(first - 1, last), page, pageSize, ranked.length, count, you ? { rank: you.rank, points: you.points, tasks: you.tasks } : null, user.id);
  },
});

function* pages<T>(rows: Iterable<T>) {
  let page: T[] = [];
  for (const row of rows) {
    page.push(row);
    if (page.length === BOARD_PAGE) { yield page; page = []; }
  }
  if (page.length) yield page;
}

/** Keep imported row IDs and avoid changing or invalidating an unchanged board. */
async function saveRanks({ db }: QueryCtx, ranked: RankedPlayer[]) {
  const [{ removed }] = await db.execute<{ removed: boolean }>(sql`with gone as (
    delete from ${flagBoardRanks} r where not exists (
      select 1 from ${flagSolves} s join ${memberProfiles} p on p.owner_id = s.owner_id and p.deactivated_at is null
      where s.owner_id = r.owner_id) returning 1
  ) select exists(select from gone) as removed`);
  let changed = removed;
  for (const page of pages(ranked)) {
    const old = new Map((await db.select().from(flagBoardRanks).where(inArray(flagBoardRanks.ownerId, page.map((r) => r.ownerId))))
      .map((r) => [r.ownerId, r]));
    const updates: (typeof flagBoardRanks.$inferInsert)[] = [];
    for (const row of page) {
      const prev = old.get(row.ownerId);
      if (!prev || prev.rank !== row.rank || prev.name !== row.name || prev.points !== row.points || prev.tasks !== row.tasks
        || prev.firstBloods !== row.firstBloods || prev.reachedAt !== row.reachedAt) updates.push({ ...row, id: prev?.id });
    }
    if (!updates.length) continue;
    await db.insert(flagBoardRanks).values(updates).onConflictDoUpdate({
      target: flagBoardRanks.id, set: {
        rank: sql`excluded.rank`, name: sql`excluded.name`, points: sql`excluded.points`, tasks: sql`excluded.tasks`,
        firstBloods: sql`excluded.first_bloods`, reachedAt: sql`excluded.reached_at`,
      },
    });
    changed = true;
  }
  return changed;
}

async function saveTaskStats({ db }: QueryCtx, tasks: Iterable<TaskStats>) {
  // NOTIFY is part of the same transaction, including for a task whose last solve disappeared.
  await db.execute(sql`with gone as (
    delete from ${flagTaskStats} t where not exists (select 1 from ${flagSolves} s where s.assignment_id = t.assignment_id)
    returning assignment_id
  ) select ${challengeNotice(sql`assignment_id`)} from gone`);
  for (const page of pages(tasks)) {
    const old = new Map((await db.select().from(flagTaskStats).where(inArray(flagTaskStats.assignmentId, page.map((r) => r.assignmentId))))
      .map((r) => [r.assignmentId, r]));
    const updates: (typeof flagTaskStats.$inferInsert)[] = [];
    for (const row of page) {
      const prev = old.get(row.assignmentId);
      if (!prev || prev.solves !== row.solves || prev.firstBlood?.ownerId !== row.firstBlood?.ownerId
        || prev.firstBlood?.name !== row.firstBlood?.name) updates.push({ ...row, id: prev?.id });
    }
    if (!updates.length) continue;
    await db.insert(flagTaskStats).values(updates).onConflictDoUpdate({
      target: flagTaskStats.id, set: { solves: sql`excluded.solves`, firstBlood: sql`excluded.first_blood` },
    }).returning({ notified: challengeNotice(sql`assignment_id`) });
  }
}

// Each read sees a single snapshot. Save the derived changes and release the next scheduled
// rebuild together, so a failed job never exposes half a board or forgets its pending request.
export const rebuildBoard = mutation({
  internal: true,
  args: t.Object({}),
  handler: async (ctx) => {
    const { db } = ctx;
    const { ranked, tasks, solves } = await boardTotals(ctx);
    const rankChanged = await saveRanks(ctx, ranked);
    const [stored] = await db.select().from(flagBoard).limit(1);
    const countsChanged = !stored || stored.players !== ranked.length || stored.solves !== solves;
    if (countsChanged) {
      const counts = { players: ranked.length, solves, builtAt: Date.now() };
      if (stored) await db.update(flagBoard).set(counts).where(eq(flagBoard.id, stored.id));
      else await db.insert(flagBoard).values(counts);
    }
    if (countsChanged || rankChanged) {
      const notice = JSON.stringify({ topic: "board:challenge", queries: ["flags.board"] });
      await db.execute(sql`select pg_notify('live', ${notice})`);
    }
    await saveTaskStats(ctx, tasks.values());
    await db.update(flagBoardState).set({ pendingAt: null }).where(isNotNull(flagBoardState.pendingAt));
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
    const firstBlood = all.find((solve) => !solve.withTutorial)?.id;
    const slice = pageSlice(matching.length, page, pageSize);
    const shown = matching.slice(slice.start, slice.end);
    const people = await ctx.db.select({ id: memberProfiles.ownerId, fullName: memberProfiles.fullName, deactivatedAt: memberProfiles.deactivatedAt })
      .from(memberProfiles).where(inArray(memberProfiles.ownerId, shown.map(({ solve }) => solve.ownerId)));
    const profiles = new Map(people.map((row) => [row.id, row]));
    return {
      rows: shown.map(({ solve, order }) => {
        const profile = profiles.get(solve.ownerId);
        return { order, name: profile?.fullName ?? "Member", inactive: Boolean(profile?.deactivatedAt), solvedAt: solve.solvedAt, points: solve.points, withTutorial: Boolean(solve.withTutorial), firstBlood: solve.id === firstBlood, wrong: wrong.get(solve.ownerId) ?? 0 };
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
