// Challenge scoring, board reads and rebuilds from convex/flags.test.ts.
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { t as schema } from "elysia";
import { account as add } from "../../../test/accounts";
import { type ApiTest, apiTest } from "../../../test/api";
import { memberProfiles } from "../../db/schema/members";
import { assignmentFlags, assignments, flagAttempts, flagBoard, flagBoardRanks, flagBoardState, flagSolves, flagTaskStats } from "../../db/schema/programs";
import { mutation } from "../../functions";
import { deleteAccount } from "../dashboard/delete-account";
import { setActive } from "../dashboard/manage";
import { get, list, submitFlag } from "./assignments";
import { board, rebuildBoard, solves } from "./flags";

const hour = 3_600_000;
const FLAG = "GDGOC{join-discord-2026}";
let current: ApiTest;
afterEach(async () => { setSystemTime(); await current?.database.drop(); });

async function setup() {
  current = await apiTest({ APPRECIATION_ADMIN_EMAILS: "owner@example.com" }, { queue: true });
  return current;
}

async function account(t: ApiTest, email: string, memberType: "member" | "core" = "member") {
  const user = await add(t, email, { name: `Nama ${email.split("@")[0]}` });
  if (memberType === "core") await t.run((tx) => tx.update(memberProfiles).set({ memberType }).where(eq(memberProfiles.ownerId, user.id)));
  return user;
}
const solve = (member: Awaited<ReturnType<typeof account>>, assignmentId: string, flag = FLAG) =>
  member.mutation(submitFlag, { assignmentId, flag });

async function task(t: ApiTest, extra: Partial<typeof assignments.$inferInsert> = {}) {
  const at = Date.now();
  return t.run(async (tx) => {
    const [row] = await tx.insert(assignments).values({
      title: "Join Discord", description: "Flag di pengumuman", status: "published", dueAt: at + 48 * hour, audience: ["member"],
      revision: 0, createdBy: "owner", createdAt: at, updatedAt: at, kind: "flag", maxPoints: 100, minPoints: 20, decrement: 10, ...extra,
    }).returning();
    if (row.kind === "flag") await tx.insert(assignmentFlags).values({ assignmentId: row.id, flag: FLAG, updatedAt: at, updatedBy: "owner" });
    return row.id;
  });
}

async function world() {
  const t = await setup();
  const owner = await account(t, "owner@example.com");
  const [a, b, c, d] = await Promise.all(["a", "b", "c", "d"].map((name) => account(t, `${name}@example.com`)));
  const id = await task(t);
  return { t, owner, a, b, c, d, id };
}

describe("solving a flag task", () => {
  it("gives members solving at the same moment different places", async () => {
    const { t, a, b, c, d, id } = await world();
    setSystemTime(new Date());
    const members = [a, b, c, d];
    const results = await Promise.all(members.map((member) => solve(member, id)));
    expect(results.map((result) => result.ok && result.place).sort()).toEqual([1, 2, 3, 4]);
    const stored = await t.run((ctx) => ctx.select().from(flagSolves).orderBy(flagSolves.place));
    expect(stored.map((row) => [row.place, row.points, row.solvedAt])).toEqual([
      [1, 100, Date.now()], [2, 90, Date.now()], [3, 80, Date.now()], [4, 70, Date.now()],
    ]);
    const winner = members.find((member) => member.id === stored[0].ownerId)!;
    const firstBlood = { firstBlood: { you: true }, mine: { order: 1, points: 100 } };
    expect((await winner.query(get, { id }))!.challenge).toMatchObject(firstBlood);
    await t.mutation(rebuildBoard, {});
    expect((await winner.query(get, { id }))!.challenge).toMatchObject(firstBlood);
    expect((await winner.query(board, {})).entries[0]).toMatchObject({ rank: 1, firstBloods: 1, you: true });
  });

  it("trims the flag, matches case, and refuses a second solve", async () => {
    const { a, b, id } = await world();
    expect(await solve(a, id, FLAG.toLowerCase())).toMatchObject({ ok: false, code: "WRONG" });
    expect(await solve(a, id, `\t${FLAG}  `)).toMatchObject({ ok: true, place: 1, points: 100 });
    await expect(solve(a, id)).rejects.toThrow("sudah memecahkan");
    await expect(solve(a, id, "salah")).rejects.toThrow("sudah memecahkan");
    // Only correct solves lower the value: the wrong try above did not.
    expect(await solve(b, id)).toMatchObject({ ok: true, place: 2, points: 90 });
  });

  it("rate-limits wrong flags per member and task, counts them, and refills a try each minute", async () => {
    const { t, a, b, id } = await world();
    const other = await task(t);
    setSystemTime(new Date());
    for (const left of [4, 3, 2, 1, 0]) expect(await solve(a, id, "GDGOC{tebak}")).toMatchObject({ ok: false, code: "WRONG", triesLeft: left });
    // With no try left even the right flag is not checked.
    const limited = await solve(a, id);
    expect(limited).toMatchObject({ ok: false, code: "LIMITED" });
    expect(!limited.ok && limited.code === "LIMITED" && limited.retryAt - Date.now()).toBe(60000);
    // Other tasks and other members have their own tries.
    expect(await solve(a, other, "salah")).toMatchObject({ code: "WRONG", triesLeft: 4 });
    expect(await solve(b, id, "salah")).toMatchObject({ code: "WRONG", triesLeft: 4 });
    setSystemTime(Date.now() + 60000);
    expect(await solve(a, id, "salah lagi")).toMatchObject({ code: "WRONG", triesLeft: 0 });
    expect(await solve(a, id)).toMatchObject({ code: "LIMITED" });
    setSystemTime(Date.now() + 60000);
    expect(await solve(a, id)).toMatchObject({ ok: true, place: 1 });
    const attempts = await t.run((ctx) => ctx.select().from(flagAttempts));
    expect(attempts.find((row) => row.ownerId === a.id && row.assignmentId === id)?.wrong).toBe(6);
    expect(JSON.stringify(attempts)).not.toContain("tebak");
  });

  it("charges simultaneous wrong flags to one bucket and never spends the same final try twice", async () => {
    const { t, a, b, id } = await world();
    setSystemTime(new Date());
    const miss = () => solve(a, id, "salah");
    const first = await Promise.all([miss(), miss(), miss()]);
    expect(first.map((r) => !r.ok && r.code === "WRONG" && r.triesLeft).sort()).toEqual([2, 3, 4]);
    const last = await Promise.all([miss(), miss(), miss()]);
    expect(last.map((r) => r.ok ? "SOLVED" : r.code === "WRONG" ? String(r.triesLeft) : r.code).sort()).toEqual(["0", "1", "LIMITED"]);
    expect(await solve(a, id)).toMatchObject({ code: "LIMITED", retryAt: Date.now() + 60000 });
    expect(await solve(b, id)).toMatchObject({ ok: true, place: 1 });
    expect(await t.run((ctx) => ctx.select().from(flagAttempts))).toMatchObject([{ ownerId: a.id, wrong: 5, tokens: 0 }]);
  });

  it("rejects staff, other audiences, drafts, closed and overdue tasks", async () => {
    const { t, owner, a, b, id } = await world();
    const core = await account(t, "core@example.com", "core");
    await expect(solve(a, await task(t, { kind: null }))).rejects.toThrow("Tugas tidak ditemukan");
    await expect(solve(core, id)).rejects.toThrow("Tugas tidak ditemukan");
    await expect(solve(owner, id)).rejects.toThrow("hanya untuk member");
    await expect(solve(a, await task(t, { status: "draft" }))).rejects.toThrow("Tugas tidak ditemukan");
    await expect(solve(a, await task(t, { status: "closed" }))).rejects.toThrow("sudah ditutup");
    await expect(solve(a, await task(t, { dueAt: Date.now() - hour }))).rejects.toThrow("Tenggat tugas ini sudah lewat");
    const open = await task(t, { dueAt: null });
    setSystemTime(Date.now() + 5 * 24 * hour);
    expect(await solve(a, open)).toMatchObject({ ok: true, place: 1 });
    await t.run((tx) => tx.update(assignments).set({ status: "closed" }).where(eq(assignments.id, open)));
    await expect(solve(b, open)).rejects.toThrow("sudah ditutup");
    expect(await t.run((tx) => tx.select().from(flagAttempts))).toEqual([]);
  });
});

describe("the Challenge board, staff solves and deletion", () => {
  it("ranks members by total locked points, ties to whoever reached the total first", async () => {
    const { t, owner, a, b, c, d, id: x } = await world();
    const y = await task(t);
    setSystemTime(new Date());
    for (const [member, id] of [[a, x], [b, y], [b, x], [a, y], [c, x]] as const) { await solve(member, id); setSystemTime(Date.now() + 1000); }
    // A 0-point solve leaves the time the total was reached alone.
    const z = await task(t, { maxPoints: 0, minPoints: 0, decrement: 0 });
    await solve(b, z);
    const result = await a.query(board, {});
    expect(result.entries.map((row) => [row.rank, row.name, row.points, row.tasks, row.firstBloods, row.you])).toEqual([
      [1, "Nama B.", 190, 3, 2, false], [2, "Nama A.", 190, 2, 1, true], [3, "Nama C.", 80, 1, 0, false],
    ]);
    expect(result.you).toEqual({ rank: 2, points: 190, tasks: 2, page: 1 });
    expect(result.stats).toEqual({ players: 3, solves: 6 });
    expect(await d.query(board, {})).toMatchObject({ you: null });
    expect(JSON.stringify(result)).not.toMatch(/ownerId|example\.com/);
    // A deactivated member leaves the board; the others keep their places and points.
    await owner.mutation(setActive, { ownerId: b.id, active: false });
    expect((await a.query(board, {})).entries.map((row) => [row.rank, row.name, row.points])).toEqual([[1, "Nama A.", 190], [2, "Nama C.", 80]]);
    expect(await t.run((ctx) => ctx.select().from(flagSolves))).toHaveLength(6);
  });

  it("stores the board in the background and pages it, the same ranking as before (#624)", async () => {
    const t = await setup();
    const members = [];
    for (let i = 0; i < 11; i++) members.push(await account(t, `m${String(i).padStart(2, "0")}@example.com`));
    const id = await task(t);
    setSystemTime(new Date());
    for (const member of members) { await solve(member, id); setSystemTime(Date.now() + 1000); }
    const last = members[10];
    const live = await last.query(board, { page: 2, pageSize: 10 });
    expect(live).toMatchObject({ page: 2, pageSize: 10, pages: 2, you: { rank: 11, page: 2 }, stats: { players: 11, solves: 11 } });
    expect(live.entries.map((row) => [row.rank, row.points, row.you])).toEqual([[11, 20, true]]);
    const livePage1 = await last.query(board, { pageSize: 10 });
    await t.mutation(rebuildBoard, {});
    expect(await t.run((ctx) => ctx.select().from(flagBoardRanks))).toHaveLength(11);
    expect(await last.query(board, { page: 2, pageSize: 10 })).toEqual(live);
    expect(await last.query(board, { pageSize: 10 })).toEqual(livePage1);
    // Members read the stored board: a solve shows only once the board is rebuilt.
    const second = await task(t);
    await t.run((ctx) => ctx.insert(flagSolves).values({ assignmentId: second, ownerId: last.id, points: 100, place: 1, solvedAt: Date.now() }));
    expect((await last.query(board, {})).you).toMatchObject({ rank: 11 });
    await t.mutation(rebuildBoard, {});
    expect((await last.query(board, {})).you).toEqual({ rank: 1, points: 120, tasks: 2, page: 1 });
    // Page sizes outside the list fall back to 25; pages past the end are empty.
    expect(await last.query(board, { page: 9, pageSize: 7 })).toMatchObject({ pageSize: 25, page: 9, pages: 1, entries: [] });
  });

  it("rebuilds once per burst of solves, 10 seconds after the first (#624)", async () => {
    const { t, a, b, c, id } = await world();
    setSystemTime(new Date());
    const first = Date.now();
    await solve(a, id); await solve(b, id); setSystemTime(first + 5000); await solve(c, id);
    const scheduled = await t.run((tx) => tx.execute<{ at: number }>(sql`
      select (extract(epoch from start_after) * 1000)::float8 as at from pgboss.job where name = 'flags.rebuildBoard'`));
    expect(scheduled.map((job) => job.at)).toEqual([first + 10000]);
    expect(await t.run(async (ctx) => (await ctx.select().from(flagBoard))[0] ?? null)).toBeNull();
    await t.mutation(rebuildBoard, {});
    expect(await t.run(async (ctx) => (await ctx.select().from(flagBoard))[0] ?? null)).toMatchObject({ players: 3, solves: 3 });
    expect((await t.run(async (ctx) => (await ctx.select().from(flagBoardState))[0]))?.pendingAt).toBeNull();
    // The next solve asks for the next rebuild.
    const d = await account(t, "late@example.com");
    await solve(d, id);
    expect(await t.sent("flags.rebuildBoard")).toHaveLength(2);
    await t.mutation(rebuildBoard, {});
    expect((await a.query(board, {})).stats).toEqual({ players: 4, solves: 4 });
  });

  it("takes a deactivated or deleted member off the stored board at the next rebuild, and drops their rank row (#624)", async () => {
    const { t, owner, a, b, c, id } = await world();
    // Every key the board sends is a display field: no account or row IDs.
    setSystemTime(new Date());
    await solve(a, id); await solve(b, id); await solve(c, id);
    await t.mutation(rebuildBoard, {});
    await owner.mutation(setActive, { ownerId: b.id, active: false });
    await owner.mutation(deleteAccount, { ownerId: c.id, confirmName: "Nama c" });
    await t.mutation(rebuildBoard, {});
    const stored = await a.query(board, {});
    expect(stored.entries.map((row) => [row.rank, row.name])).toEqual([[1, "Nama A."]]);
    expect(Object.keys(stored.entries[0]).sort()).toEqual(["firstBloods", "name", "points", "rank", "reachedAt", "tasks", "you"]);
    expect(await t.run(async (ctx) => (await ctx.select().from(flagBoardRanks)).map((row) => row.ownerId))).toEqual([a.id]);
  });

  it("lists a task's solves and wrong tries for staff", async () => {
    const { t, owner, a, b, id } = await world();
    await solve(a, id, "salah"); await solve(a, id, "salah lagi"); await solve(a, id);
    await solve(b, id);
    const all = { search: "", page: 1, pageSize: 25 };
    const list = await owner.query(solves, { id, ...all });
    expect(list?.rows.map((row) => [row.order, row.name, row.points, row.wrong])).toEqual([[1, "Nama a", 100, 2], [2, "Nama b", 90, 0]]);
    expect(list).toMatchObject({ solved: 2, total: 2, wrong: 2, wrongMembers: 1 });
    const hand = await task(t, { kind: null });
    expect(await owner.query(solves, { id: hand, ...all })).toBeNull();
    // A page at a time, each solve keeping its place, and a name search through the profiles' search index (#685).
    expect(await owner.query(solves, { id, search: "", page: 2, pageSize: 1 })).toMatchObject({ rows: [{ order: 2, name: "Nama b" }], total: 2, page: 2, pageCount: 2, solved: 2 });
    expect(await owner.query(solves, { id, search: "", page: 9, pageSize: 1 })).toMatchObject({ page: 2 });
    await t.run(async (ctx) => {
      await ctx.update(memberProfiles).set({ fullName: "Bima Sakti" }).where(eq(memberProfiles.ownerId, b.id));
    });
    expect(await owner.query(solves, { id, ...all, search: "bima" })).toMatchObject({ rows: [{ order: 2, name: "Bima Sakti" }], total: 1, solved: 2, wrong: 2 });
  });

  it("shows members the next solver's points, the solves, first blood and their own solve", async () => {
    const { t, a, b, c, id } = await world();
    const view = async (member: typeof a) => (await member.query(get, { id }))!.challenge;
    expect(await view(a)).toMatchObject({ pointsNow: 100, solves: 0, firstBlood: null, mine: null, nextTryAt: null });
    await solve(b, id);
    await solve(a, id);
    expect(await view(a)).toMatchObject({ pointsNow: 80, solves: 2, firstBlood: { name: "Nama B.", you: false }, mine: { points: 90, order: 2 } });
    expect((await view(b))?.firstBlood).toEqual({ name: "Nama B.", you: true });
    // A deactivated first solver is not shown; their solve still counts toward the points.
    await t.run((tx) => tx.update(memberProfiles).set({ deactivatedAt: Date.now() }).where(eq(memberProfiles.ownerId, b.id)));
    expect(await view(c)).toMatchObject({ pointsNow: 80, solves: 2, firstBlood: { name: "Nama A.", you: false } });
    // Out of tries: when the next one opens, from the stored bucket alone.
    setSystemTime(new Date());
    for (let i = 0; i < 5; i++) await solve(c, id, "salah");
    expect((await view(c))?.nextTryAt).toBe(Date.now() + 60000);
    const [listed] = await a.query(list, {});
    expect(listed).toMatchObject({ kind: "flag", points: 90, submittedAt: expect.any(Number), score: null });
  });

  it("reads the task's stored row once built: the count and first blood follow the rebuild, a member's own solve shows at once (#626)", async () => {
    const { t, a, b, c, d, id } = await world();
    const view = async (member: typeof a) => (await member.query(get, { id }))!.challenge;
    setSystemTime(new Date());
    await solve(b, id); setSystemTime(Date.now() + 1000); await solve(a, id); setSystemTime(Date.now() + 1000);
    await t.mutation(rebuildBoard, {});
    expect(await t.run((ctx) => ctx.select().from(flagTaskStats))).toMatchObject([{ assignmentId: id, solves: 2, firstBlood: { ownerId: b.id, name: "Nama B." } }]);
    expect(await view(c)).toMatchObject({ pointsNow: 80, solves: 2, firstBlood: { name: "Nama B.", you: false }, mine: null });
    expect(await view(a)).toMatchObject({ mine: { points: 90, order: 2 } });
    // A solve the rebuild hasn't seen yet: others still see the stored count, the solver sees their own solve and order.
    await t.run((ctx) => ctx.insert(flagSolves).values({ assignmentId: id, ownerId: d.id, points: 80, place: 3, solvedAt: Date.now() }));
    expect(await view(c)).toMatchObject({ solves: 2, pointsNow: 80 });
    expect(await view(d)).toMatchObject({ solves: 3, pointsNow: 70, mine: { points: 80, order: 3 } });
    await t.mutation(rebuildBoard, {});
    expect(await view(c)).toMatchObject({ solves: 3, pointsNow: 70 });
    // A deactivated first solver: first blood passes to the next one shown at the next rebuild; their solve still counts.
    await t.run((tx) => tx.update(memberProfiles).set({ deactivatedAt: Date.now() }).where(eq(memberProfiles.ownerId, b.id)));
    await t.mutation(rebuildBoard, {});
    expect(await view(c)).toMatchObject({ solves: 3, firstBlood: { name: "Nama A.", you: false } });
    // With no solves left, the row goes and the page counts live again.
    await t.run((tx) => tx.delete(flagSolves));
    await t.mutation(rebuildBoard, {});
    expect(await t.run((ctx) => ctx.select().from(flagTaskStats))).toEqual([]);
    expect(await view(c)).toMatchObject({ solves: 0, pointsNow: 100, firstBlood: null });
  });

  it("removes a deleted member's solves and tries: first blood passes on and others keep their points", async () => {
    const { t, owner, a, b, c, id } = await world();
    await solve(a, id, "salah"); await solve(a, id); await solve(b, id); await solve(c, id, "salah");
    const counts = await owner.mutation(deleteAccount, { ownerId: a.id, confirmName: "Nama a" });
    expect(counts).toMatchObject({ flagSolves: 1, flagAttempts: 1 });
    const view = (await b.query(get, { id }))!.challenge;
    expect(view).toMatchObject({ firstBlood: { name: "Nama B.", you: true }, solves: 1, pointsNow: 90, mine: { points: 90, order: 1 } });
    expect((await c.query(board, {})).entries.map((row) => [row.name, row.points, row.firstBloods])).toEqual([["Nama B.", 90, 1]]);
    expect(await t.run(async (ctx) => (await ctx.select().from(flagAttempts)).map((row) => row.ownerId))).toEqual([c.id]);
  });

  it("never returns the expected flag in a member response", async () => {
    const { a, id } = await world();
    expect(JSON.stringify(await a.query(get, { id }))).not.toContain(FLAG);
    expect(JSON.stringify(await a.query(list, {}))).not.toContain(FLAG);
    expect(JSON.stringify(await solve(a, id, "salah"))).not.toContain(FLAG);
    expect(JSON.stringify(await solve(a, id))).not.toContain(FLAG);
  });

  it("delivers task and board invalidations only after their transactions", async () => {
    const { t, a, id } = await world();
    const other = await task(t);
    const messages: unknown[] = [];
    const drained = Promise.withResolvers<void>();
    const listener = await t.database.db.$client.listen("live", (body) => {
      if (body === "end-of-test") drained.resolve();
      else messages.push(JSON.parse(body));
    });
    try {
      const discard = mutation({
        args: schema.Object({}), handler: async (ctx) => {
          await submitFlag.handler(ctx, { assignmentId: other, flag: FLAG });
          await rebuildBoard.handler(ctx, {});
          throw new Error("discard the transaction");
        },
      });
      await expect(a.mutation(discard, {})).rejects.toThrow("discard the transaction");
      expect(await t.sent("flags.rebuildBoard")).toEqual([]);
      await solve(a, id, "salah");
      await solve(a, id);
      await t.mutation(rebuildBoard, {});
      await t.mutation(rebuildBoard, {}); // no changes
      await solve(a, other);
      await t.mutation(rebuildBoard, {}); // the first task did not change
      await t.run((tx) => tx.delete(flagSolves).where(eq(flagSolves.assignmentId, other)));
      await t.mutation(rebuildBoard, {}); // a removed task still needs a notice
      // PostgreSQL delivers transactions in commit order. The marker drains earlier notices without a sleep.
      await t.run((tx) => tx.execute(sql`select pg_notify('live', 'end-of-test')`));
      await drained.promise;
      const challenge = { topic: `challenge:${id}`, queries: ["assignments.get"] };
      const changed = { topic: `challenge:${other}`, queries: ["assignments.get"] };
      const scores = { topic: "board:challenge", queries: ["flags.board"] };
      expect(messages).toEqual([challenge, challenge, scores, challenge, changed, scores, changed, scores, changed]);
    } finally {
      await listener.unlisten();
    }
  });
});
