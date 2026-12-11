// Port of convex/bogorRun.test.ts's standings and moderation cases.
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import { BOARD_SIZE, LEADERBOARD_SIZE, RANK_CAP, weekKey } from "../../../packages/shared/src/lib/bogor-run/leaderboard";
import { giveRole } from "../../../test/accounts";
import { type ApiTest, apiTest } from "../../../test/api";
import { gameBests, gamePlayers } from "../../db/schema/bogor-run";
import { memberProfiles } from "../../db/schema/members";
import { seedRoles } from "../access/seed";
import { syncBoardVisibility } from "./board";
import { board, leaderboard } from "./leaderboard";
import { setHidden } from "./moderation";
import { account, play, SECRET, submit, T0, tokenFor } from "./testing";

let t: ApiTest;
beforeEach(async () => {
  t = await apiTest({ BETTER_AUTH_SECRET: SECRET, APPRECIATION_ADMIN_EMAILS: "owner@example.com,owner2@example.com" });
  setSystemTime(T0);
  await t.mutation(seedRoles, {});
});
afterEach(async () => { setSystemTime(); await t.database.drop(); });
const players = () => t.run((db) => db.select().from(gamePlayers));
// Same transaction as dashboard.setActive in #61, until the dashboard lands.
async function setActive(ownerId: string, active: boolean) {
  await t.run(async (db) => {
    await db.update(memberProfiles).set({ deactivatedAt: active ? null : Date.now() }).where(eq(memberProfiles.ownerId, ownerId));
    await syncBoardVisibility(db, ownerId, !active);
  });
}

describe("Bogor Run standings", () => {
  it("keeps only improving bests, per week and all time, with the week taken from the token", async () => {
    const rania = await account(t, "rania@example.com", { name: "Rania Putri" });
    const sunday = Date.UTC(2026, 9, 4, 16, 58); // Sunday 4 Oct, 23:58 WIB: the run ends after Monday begins.
    const high = await tokenFor(11, sunday), highRun = play(11, 30);
    expect(await submit(rania, high, highRun, { lag: 5 * 60_000 })).toMatchObject({ week: { key: "2026-09-28", improved: true }, all: { improved: true } });
    expect(weekKey(Date.now())).toBe("2026-10-05");

    const low = await tokenFor(12, Date.now()), lowRun = play(12);
    expect(lowRun.score).toBeLessThan(highRun.score);
    expect(await submit(rania, low, lowRun)).toEqual({
      ok: true, score: lowRun.score,
      week: { key: "2026-10-05", best: lowRun.score, rank: 1, improved: true },
      all: { best: highRun.score, rank: 1, improved: false },
    });
    const same = await tokenFor(12, Date.now());
    expect(await submit(rania, same, lowRun)).toMatchObject({ week: { best: lowRun.score, improved: false }, all: { improved: false } });

    await t.run((db) => db.update(memberProfiles).set({ fullName: "Rania Kusuma" }).where(eq(memberProfiles.ownerId, rania.id)));
    const better = await tokenFor(13, Date.now()), betterRun = play(13, 45);
    expect(betterRun.score).toBeGreaterThan(highRun.score);
    expect(await submit(rania, better, betterRun)).toMatchObject({ week: { best: betterRun.score, improved: true }, all: { best: betterRun.score, improved: true } });

    const lastWeek = await rania.query(leaderboard, { period: "week", week: "2026-09-28" });
    expect(lastWeek.entries).toEqual([{ id: expect.any(String), rank: 1, name: "Rania P.", score: highRun.score, endTick: highRun.endTick, you: true }]);
    const thisWeek = await rania.query(leaderboard, { period: "week" });
    expect(thisWeek).toMatchObject({ key: "2026-10-05", entries: [{ name: "Rania K.", score: betterRun.score }] });
    expect((await rania.query(board, { period: "week" })).stats).toEqual({ players: 1, runs: 3 });
    expect((await rania.query(board, { period: "all" })).stats).toEqual({ players: 1, runs: 4 });
    await expect(rania.query(leaderboard, { period: "week", week: "2026-10-06" })).rejects.toThrow("tidak valid");
    expect((await rania.query(leaderboard, { period: "all", week: "bukan" })).key).toBe("all");
  });

  it("keeps each best's server-replayed run time, changing it only with the best, and a dash's null for older bests", async () => {
    const rania = await account(t, "rania@example.com", { name: "Rania Putri" });
    const bima = await account(t, "bima@example.com", { name: "Bima Sakti" });
    const times = async (user: Pick<ApiTest, "query">, period: "week" | "all") => {
      const board = await user.query(leaderboard, { period });
      return { entries: board.entries.map(({ name, score, endTick }) => [name, score, endTick]), you: board.you && [board.you.score, board.you.endTick] };
    };
    const first = play(31, 20);
    await submit(rania, await tokenFor(31, Date.now()), first);
    expect(await times(rania, "week")).toEqual({ entries: [["Rania P.", first.score, first.endTick]], you: [first.score, first.endTick] });

    // A lower run keeps the best and its time; a client-reported endTick never reaches the board, only the replay's.
    const lower = play(32);
    expect(lower.score).toBeLessThan(first.score);
    await submit(rania, await tokenFor(32, Date.now()), lower);
    expect(await times(rania, "all")).toEqual({ entries: [["Rania P.", first.score, first.endTick]], you: [first.score, first.endTick] });
    const forged = await tokenFor(33, Date.now()), better = play(33, 40);
    expect(better.score).toBeGreaterThan(first.score);
    expect(await submit(rania, forged, better, { endTick: better.endTick + 120 })).toMatchObject({ ok: false, code: "INVALID" });
    await submit(rania, forged, better);
    const best = (await t.run((db) => db.select().from(gameBests).orderBy(gameBests.period))).map(({ period, score, endTick }) => [period, score, endTick]);
    expect(best).toEqual([[weekKey(T0), better.score, better.endTick], ["all", better.score, better.endTick]]);

    // Bests saved before times were kept have none, until the player's next best.
    await t.run((db) => db.insert(gameBests).values({ ownerId: bima.id, period: weekKey(T0), score: 5, name: "Bima S.", achievedAt: T0, hidden: false }));
    expect(await times(bima, "week")).toEqual({ entries: [["Rania P.", better.score, better.endTick], ["Bima S.", 5, null]], you: [5, null] });
  });
});
