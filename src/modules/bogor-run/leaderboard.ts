import { and, desc, eq, inArray } from "drizzle-orm";
import { t } from "elysia";
import { BOARD_SIZE, isWeekKey, LEADERBOARD_SIZE, shortName, weekKey } from "../../../packages/shared/src/lib/bogor-run/leaderboard";
import type { Tx } from "../../db/client";
import { gameBests, gamePlayers } from "../../db/schema/bogor-run";
import { ApiError, query } from "../../functions";
import { requireMember, shownAccess } from "../access/permissions";
import { moderation } from "./moderation";
import { bestOf, rankOf, statsOf } from "./standings";

const periodArgs = t.Object({ period: t.Union([t.Literal("week"), t.Literal("all")]), week: t.Optional(t.String()) });
function periodKey(args: { period: "week" | "all"; week?: string }) {
  if (args.period === "all") return "all";
  const key = args.week ?? weekKey(Date.now());
  if (!isWeekKey(key)) throw new ApiError("INVALID", "Minggu papan skor tidak valid.");
  return key;
}

// Break ties before the limit, even if more than 200 players share the last score.
function topRows(db: Tx, key: string, hidden: boolean, size: number) {
  return db.select().from(gameBests).where(and(eq(gameBests.period, key), eq(gameBests.hidden, hidden)))
    .orderBy(desc(gameBests.score), gameBests.achievedAt, gameBests.creationTime, gameBests.id).limit(size);
}

async function standings(db: Tx, key: string, size: number, viewer: string | null) {
  const rows = await topRows(db, key, false, size);
  let rank = 0;
  const ranked = rows.map((row, index) => {
    if (rows[index - 1]?.score !== row.score) rank = index + 1;
    return { row, rank };
  });
  const mine = viewer ? await bestOf(db, viewer, key) : null;
  const listed = mine && ranked.find(({ row }) => row.id === mine.id);
  return {
    ranked,
    you: mine ? { rank: mine.hidden ? null : listed ? listed.rank : await rankOf(db, key, mine.score), score: mine.score, endTick: mine.endTick, hidden: mine.hidden } : null,
  };
}

export const leaderboard = query({
  args: periodArgs,
  handler: async (ctx, args) => {
    const key = periodKey(args);
    const access = await shownAccess(ctx);
    const viewer = access?.user.emailVerified ? access.user.id : null;
    const { ranked, you } = await standings(ctx.db, key, LEADERBOARD_SIZE, viewer);
    return {
      key, entries: ranked.map(({ row, rank }) => ({ id: row.id, rank, name: row.name, score: row.score, endTick: row.endTick, you: row.ownerId === viewer })),
      you, signedIn: Boolean(viewer),
    };
  },
});

export const board = query({
  args: periodArgs,
  handler: async (ctx, args) => {
    const access = await requireMember(ctx);
    const key = periodKey(args), staff = access.permissions.has("games.moderate"), viewer = access.user.id;
    const { ranked, you } = await standings(ctx.db, key, BOARD_SIZE, viewer);
    const hidden = staff ? await topRows(ctx.db, key, true, BOARD_SIZE) : [];
    const players = hidden.length ? await ctx.db.select().from(gamePlayers).where(inArray(gamePlayers.ownerId, hidden.map((row) => row.ownerId))) : [];
    const byOwner = new Map(players.map((row) => [row.ownerId, row]));
    const targetOf = staff ? await moderation(ctx, access, [
      ...ranked.map(({ row }) => row.ownerId), ...hidden.map((row) => row.ownerId),
      ...players.flatMap((player) => player.hiddenAt && player.hiddenBy ? [player.hiddenBy] : []),
    ]) : null;
    const entries = ranked.map(({ row, rank }) => ({
      id: row.id, rank, name: row.name, score: row.score, achievedAt: row.achievedAt, hidden: false, you: row.ownerId === viewer,
      canHide: targetOf !== null && !targetOf(row.ownerId).refusal(null),
    }));
    const hiddenEntries = targetOf ? hidden.map((row) => {
      const player = byOwner.get(row.ownerId), target = targetOf(row.ownerId);
      const hiddenAt = player?.hiddenAt ?? null, hiddenByRole = hiddenAt === null ? null : player?.hiddenByRole ?? "admin";
      return {
        id: row.id, rank: null, name: row.name, score: row.score, achievedAt: row.achievedAt, hidden: true, you: row.ownerId === viewer,
        hiddenAt, hiddenBy: hiddenAt !== null && player?.hiddenBy ? shortName(targetOf(player.hiddenBy).name) : null,
        hiddenByRole, inactive: target.inactive, canRestore: (hiddenAt !== null || !target.inactive) && !target.refusal(hiddenByRole),
      };
    }) : [];
    const stats = await statsOf(ctx.db, key);
    return { key, entries, hiddenEntries, you, canModerate: staff, stats: { players: stats?.players ?? 0, runs: stats?.runs ?? 0 } };
  },
});
