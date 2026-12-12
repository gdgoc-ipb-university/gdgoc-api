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

  it("ranks ties together, earliest first, and hides moderated players from the public", async () => {
    const owner = await account(t, "owner@example.com", { name: "Pemilik Situs" });
    const bima = await account(t, "bima@example.com", { name: "Bima Sakti" });
    const rania = await account(t, "rania@example.com", { name: "Rania Putri" });
    const cici = await account(t, "cici@example.com", { name: "Cici Lestari" });
    const tie = play(21);
    await submit(bima, await tokenFor(21, Date.now()), tie);
    await submit(rania, await tokenFor(21, Date.now()), tie);
    const topRun = play(22, 20);
    await submit(cici, await tokenFor(22, Date.now()), topRun);

    const ranks = (board: { entries: { name: string; rank: number | null }[] }) => board.entries.map(({ name, rank }) => [name, rank]);
    expect(ranks(await t.query(leaderboard, { period: "week" }))).toEqual([["Cici L.", 1], ["Bima S.", 2], ["Rania P.", 2]]);
    const hideCici = (await owner.query(board, { period: "week" })).entries[0];
    await expect(bima.mutation(setHidden, { entryId: hideCici.id, hidden: true })).rejects.toThrow("hanya untuk pemegang izin");
    await owner.mutation(setHidden, { entryId: hideCici.id, hidden: true });

    expect(ranks(await t.query(leaderboard, { period: "week" }))).toEqual([["Bima S.", 1], ["Rania P.", 1]]);
    expect(ranks(await t.query(leaderboard, { period: "all" }))).toEqual([["Bima S.", 1], ["Rania P.", 1]]);
    expect((await cici.query(leaderboard, { period: "week" })).you).toEqual({ rank: null, score: topRun.score, endTick: topRun.endTick, hidden: true });
    const staffView = await owner.query(board, { period: "week" });
    expect(staffView).toMatchObject({ canModerate: true, stats: { players: 3, runs: 3 }, you: null });
    expect(staffView.entries.map(({ name, rank, hidden, canHide }) => [name, rank, hidden, canHide])).toEqual([["Bima S.", 1, false, true], ["Rania P.", 1, false, true]]);
    expect(staffView.hiddenEntries).toEqual([{
      id: hideCici.id, rank: null, name: "Cici L.", score: topRun.score, achievedAt: expect.any(Number), hidden: true, you: false,
      hiddenAt: expect.any(Number), hiddenBy: "Pemilik S.", hiddenByRole: "owner", inactive: false, canRestore: true,
    }]);
    const memberView = await bima.query(board, { period: "week" });
    expect(memberView).toMatchObject({ canModerate: false, you: { rank: 1, score: tie.score, hidden: false }, hiddenEntries: [] });
    expect(memberView.entries.map(({ name }) => name)).toEqual(["Bima S.", "Rania P."]);
    expect(memberView.entries[0]).toEqual({ id: expect.any(String), rank: 1, name: "Bima S.", score: tie.score, achievedAt: expect.any(Number), hidden: false, you: true, canHide: false });

    // Moderation sticks to the player: a later best stays hidden until staff restore it.
    const again = await submit(cici, await tokenFor(23, Date.now()), play(23, 25));
    expect(again).toMatchObject({ ok: true, week: { rank: null }, all: { rank: null } });
    expect(ranks(await t.query(leaderboard, { period: "week" }))).toEqual([["Bima S.", 1], ["Rania P.", 1]]);
    await owner.mutation(setHidden, { entryId: hideCici.id, hidden: false });
    expect(ranks(await t.query(leaderboard, { period: "all" }))).toEqual([["Cici L.", 1], ["Bima S.", 2], ["Rania P.", 2]]);
    // The audit keeps who hid the player and who brought them back.
    const [record] = await players();
    expect(record).toMatchObject({ ownerId: cici.id, hiddenBy: owner.id, hiddenByRole: "owner", restoredBy: owner.id, restoredAt: expect.any(Number) });
    expect(record.hiddenAt).toBeNull();
    await expect(t.query(board, { period: "all" })).rejects.toThrow("Masuk kembali");
  });

  it("orders ties at the cut by who got there first and caps rank counting", async () => {
    const rania = await account(t, "rania@example.com");
    const best = (ownerId: string, score: number, achievedAt: number) => ({ ownerId, period: "all", score, name: ownerId, achievedAt, hidden: false });
    await t.run((db) => db.insert(gameBests).values([
      ...Array.from({ length: LEADERBOARD_SIZE - 1 }, (_, i) => best(`atas-${i}`, 1000 + i, T0)),
      ...Array.from({ length: 205 }, (_, i) => best(`seri-${i}`, 500, T0 + i)),
    ]));
    const top = await t.query(leaderboard, { period: "all" });
    expect(top.entries).toHaveLength(LEADERBOARD_SIZE);
    expect(top.entries.at(-1)).toMatchObject({ name: "seri-0", rank: LEADERBOARD_SIZE });

    await t.run((db) => db.insert(gameBests).values(Array.from({ length: RANK_CAP }, (_, i) => best(`ramai-${i}`, 400, T0))));
    const run = play(31);
    expect(run.score).toBeLessThan(400);
    expect(await submit(rania, await tokenFor(31, Date.now()), run)).toMatchObject({ all: { rank: null } });
    expect((await rania.query(leaderboard, { period: "all" })).you).toEqual({ rank: null, score: run.score, endTick: run.endTick, hidden: false });
  });

  it("never exposes owner ids or emails", async () => {
    const owner = await account(t, "owner@example.com", { name: "Pemilik Situs" });
    const rania = await account(t, "rania@example.com", { name: "Rania Putri" });
    await submit(rania, await tokenFor(41, Date.now()), play(41));
    await submit(owner, await tokenFor(42, Date.now()), play(42));
    const views = [
      await t.query(leaderboard, { period: "week" }), await rania.query(leaderboard, { period: "all" }),
      await owner.query(board, { period: "week" }), await rania.query(board, { period: "all" }),
    ];
    const text = JSON.stringify(views);
    for (const secret of [owner.id, rania.id, owner.email, rania.email, "ownerId", "@", "Putri"]) expect(text).not.toContain(secret);
  });
});

describe("Bogor Run moderation", () => {
  it("lists hidden players for staff apart from the top 100, so they can always be restored", async () => {
    const owner = await account(t, "owner@example.com", { name: "Pemilik Situs" }), cici = await account(t, "cici@example.com", { name: "Cici Lestari" });
    const run = play(51);
    await submit(cici, await tokenFor(51, Date.now()), run);
    const [entry] = (await owner.query(board, { period: "all" })).entries;
    await owner.mutation(setHidden, { entryId: entry.id, hidden: true });
    await t.run((db) => db.insert(gameBests).values(Array.from({ length: BOARD_SIZE + 5 }, (_, i) => ({
      ownerId: `atas-${i}`, period: "all", score: run.score + 100 + i, name: "Atas", achievedAt: T0, hidden: false,
    }))));
    const staff = await owner.query(board, { period: "all" });
    expect(staff.entries).toHaveLength(BOARD_SIZE);
    expect(staff.entries.every((row) => !row.hidden && row.rank !== null)).toBe(true);
    expect(staff.hiddenEntries).toMatchObject([{ id: entry.id, name: "Cici L.", score: run.score, canRestore: true }]);
    expect((await cici.query(board, { period: "all" })).hiddenEntries).toEqual([]);
    await owner.mutation(setHidden, { entryId: staff.hiddenEntries[0].id, hidden: false });
    expect((await owner.query(board, { period: "all" })).hiddenEntries).toEqual([]);
    expect((await cici.query(leaderboard, { period: "all" })).you).toEqual({ rank: BOARD_SIZE + 6, score: run.score, endTick: run.endTick, hidden: false });
  });

  it("follows the dashboard hierarchy: admins moderate members only, never themselves, and cannot undo an owner", async () => {
    const owner = await account(t, "owner@example.com", { name: "Pemilik Situs" }), owner2 = await account(t, "owner2@example.com", { name: "Pemilik Kedua" });
    const admin = await account(t, "admin@example.com", { name: "Admin Satu" }), admin2 = await account(t, "admin2@example.com", { name: "Admin Dua" });
    const m1 = await account(t, "m1@example.com", { name: "Anggota Satu" }), m2 = await account(t, "m2@example.com", { name: "Anggota Dua" });
    await giveRole(t, owner, admin.id, "admin"); await giveRole(t, owner, admin2.id, "admin");
    const people = [owner, owner2, admin, admin2, m1, m2];
    for (const [i, person] of people.entries()) await submit(person, await tokenFor(60 + i, Date.now()), play(60 + i, i));
    const ids = new Map((await owner.query(board, { period: "all" })).entries.map((row) => [row.name, row.id]));
    const entry = (name: string) => ids.get(name)!;
    const hide = (who: typeof owner, name: string, hidden = true) => who.mutation(setHidden, { entryId: entry(name), hidden });

    // What each staff view offers matches what setHidden allows.
    const flags = async (who: typeof owner) => Object.fromEntries((await who.query(board, { period: "all" })).entries.map((row) => [row.name, row.canHide]));
    expect(await flags(owner)).toEqual({ "Pemilik S.": false, "Pemilik K.": true, "Admin S.": true, "Admin D.": true, "Anggota S.": true, "Anggota D.": true });
    expect(await flags(admin)).toEqual({ "Pemilik S.": false, "Pemilik K.": false, "Admin S.": false, "Admin D.": false, "Anggota S.": true, "Anggota D.": true });
    await expect(hide(admin, "Pemilik S.")).rejects.toThrow("Hanya pemilik");
    await expect(hide(admin, "Admin D.")).rejects.toThrow("Hanya pemilik");
    await expect(hide(admin, "Admin S.")).rejects.toThrow("skormu sendiri");
    await expect(hide(owner, "Pemilik S.")).rejects.toThrow("skormu sendiri");
    await expect(hide(m1, "Anggota D.")).rejects.toThrow("hanya untuk pemegang izin");
    await hide(owner, "Pemilik K."); await hide(owner, "Admin D.");
    expect((await t.query(leaderboard, { period: "all" })).entries.map(({ name }) => name).sort()).toEqual(["Admin S.", "Anggota D.", "Anggota S.", "Pemilik S."]);

    // An owner's hide stays an owner's: an admin can neither undo it nor take it over by hiding again.
    await hide(owner, "Anggota D.");
    await expect(hide(admin, "Anggota D.", false)).rejects.toThrow("hanya pemilik");
    await hide(admin, "Anggota D.");
    expect((await players()).find((row) => row.ownerId === m2.id)).toMatchObject({ hiddenBy: owner.id, hiddenByRole: "owner" });
    // An admin's hide can be undone by any staff; the record keeps both sides.
    await hide(admin, "Anggota S.");
    const adminView = await admin.query(board, { period: "all" });
    expect(Object.fromEntries(adminView.hiddenEntries.map((row) => [row.name, [row.hiddenBy, row.hiddenByRole, row.canRestore]]))).toEqual({
      "Pemilik K.": ["Pemilik S.", "owner", false], "Admin D.": ["Pemilik S.", "owner", false], "Anggota D.": ["Pemilik S.", "owner", false], "Anggota S.": ["Admin S.", "admin", true],
    });
    expect((await owner.query(board, { period: "all" })).hiddenEntries.every((row) => row.canRestore)).toBe(true);
    await hide(owner, "Anggota S.", false);
    await hide(owner, "Anggota D.", false);
    expect((await players()).find((row) => row.ownerId === m1.id)).toMatchObject({ hiddenBy: admin.id, hiddenByRole: "admin", restoredBy: owner.id, restoredAt: expect.any(Number) });
    expect((await t.query(leaderboard, { period: "all" })).entries.map(({ name }) => name)).toContain("Anggota D.");
    const text = JSON.stringify(await admin.query(board, { period: "all" }));
    for (const secret of people.flatMap((person) => [person.id, person.email])) expect(text).not.toContain(secret);
  });

  it("hides deactivated members and brings them back on reactivation unless staff hid them too", async () => {
    const owner = await account(t, "owner@example.com", { name: "Pemilik Situs" }), admin = await account(t, "admin@example.com", { name: "Admin Satu" });
    const gone = await account(t, "gone@example.com", { name: "Pergi Jauh" }), stay = await account(t, "stay@example.com", { name: "Tetap Ada" });
    await giveRole(t, owner, admin.id, "admin");
    await submit(gone, await tokenFor(71, Date.now()), play(71, 10));
    await submit(stay, await tokenFor(72, Date.now()), play(72));
    const names = async () => (await t.query(leaderboard, { period: "all" })).entries.map(({ name }) => name);
    const entryId = (await owner.query(board, { period: "all" })).entries.find((row) => row.name === "Pergi J.")!.id;
    expect(await names()).toEqual(["Pergi J.", "Tetap A."]);

    await setActive(gone.id, false);
    expect(await names()).toEqual(["Tetap A."]);
    expect((await admin.query(board, { period: "all" })).hiddenEntries).toMatchObject([{ id: entryId, inactive: true, hiddenAt: null, hiddenBy: null, canRestore: false }]);
    await expect(owner.mutation(setHidden, { entryId, hidden: false })).rejects.toThrow("dinonaktifkan");
    await setActive(gone.id, true);
    expect(await names()).toEqual(["Pergi J.", "Tetap A."]);

    // Hidden by staff and deactivated: reactivation keeps the staff hide, and restoring it while inactive keeps them hidden.
    await owner.mutation(setHidden, { entryId, hidden: true });
    await setActive(gone.id, false);
    await setActive(gone.id, true);
    expect(await names()).toEqual(["Tetap A."]);
    await setActive(gone.id, false);
    await owner.mutation(setHidden, { entryId, hidden: false });
    expect(await names()).toEqual(["Tetap A."]);
    expect((await owner.query(board, { period: "all" })).hiddenEntries).toMatchObject([{ inactive: true, hiddenAt: null, canRestore: false }]);
    await setActive(gone.id, true);
    expect(await names()).toEqual(["Pergi J.", "Tetap A."]);
  });
});
