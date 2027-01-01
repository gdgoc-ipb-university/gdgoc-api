// A flag task's paid tutorial (gdgoc-web#970): what it costs, who reads it, and first blood without it.
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import { t as schema } from "elysia";
import { account as add, type Account } from "../../../test/accounts";
import { type ApiTest, apiTest } from "../../../test/api";
import { memberProfiles, roleAssignments, roles } from "../../db/schema/members";
import { assignments, assignmentTutorials, flagSolves, flagTaskStats, flagTutorialOpens } from "../../db/schema/programs";
import { mutation } from "../../functions";
import { deleteAccount } from "../dashboard/delete-account";
import { create, get, list, mine, openTutorial, remove, setStatus, submitFlag, update } from "./assignments";
import { board, rebuildBoard, solves } from "./flags";

const FLAG = "GDGOC{contoh}", TEXT = "Langkah pertama: buka situsnya.";
const hour = 3_600_000;
let t: ApiTest, owner: Account, id: string;
afterEach(async () => { setSystemTime(); await t?.database.drop(); });

const points = { maxPoints: "100", minPoints: "50", decrement: "1" };
const values = (flag: object = {}) => ({
  title: "Cari flag", description: "Temukan flag-nya.", dueAt: "", noDue: true, audience: ["member" as const],
  flag: { flag: FLAG, ...points, tutorial: TEXT, ...flag },
});
const member = (name: string) => add(t, `${name}@example.com`, { name: `Nama ${name}` });
const solve = (who: Account, assignmentId = id, flag = FLAG) => who.mutation(submitFlag, { assignmentId, flag });
const open = (who: Account, assignmentId = id) => who.mutation(openTutorial, { assignmentId });
const challenge = async (who: Account, task = id) => (await who.query(get, { id: task }))!.challenge!;
const opens = () => t.run((tx) => tx.select().from(flagTutorialOpens));

async function world(flag: object = {}) {
  t = await apiTest({ APPRECIATION_ADMIN_EMAILS: "owner@example.com" }, { queue: true });
  owner = await add(t, "owner@example.com");
  id = await owner.mutation(create, { values: values(flag), publish: true });
}
/** Solves by accounts that don't matter here, so the next member is solver `count + 1`. */
const earlier = (count: number) => t.run((tx) => tx.insert(flagSolves).values(
  Array.from({ length: count }, (_, n) => ({ assignmentId: id, ownerId: `lain-${n}`, points: 50, place: n + 1, solvedAt: n + 1 }))));

async function holder(name: string, permission: "assignments.manage" | "assignments.review") {
  const user = await member(name);
  await t.run(async (tx) => {
    await tx.insert(roles).values({ id: name, name, description: "", permissions: [permission], updatedAt: 1, updatedBy: "test" });
    await tx.insert(roleAssignments).values({ ownerId: user.id, roleId: name, assignedBy: "test", assignedAt: 1 });
  });
  return user;
}

describe("the tutorial's cost", () => {
  it.each([[1, 100, 80], [11, 90, 70], [26, 75, 55], [51, 50, 30], [60, 50, 30]])("solver %i gets %i without and %i with it", async (place, without, withIt) => {
    await world();
    const [a, b] = [await member("a"), await member("b")];
    if (place > 1) await earlier(place - 1);
    expect(await challenge(b)).toMatchObject({ pointsNow: without, tutorial: { cost: 20, opened: false } });
    await open(b);
    expect((await challenge(b)).pointsNow).toBe(withIt);
    expect((await challenge(a)).pointsNow).toBe(without);
    expect(await solve(b)).toMatchObject({ ok: true, place, points: withIt });
    // They still take a place, so the next solver gets less.
    expect(await solve(a)).toMatchObject({ ok: true, place: place + 1, points: Math.max(50, 100 - place) });
    expect((await t.run((tx) => tx.select().from(flagSolves).where(eq(flagSolves.ownerId, a.id))))[0].withTutorial).toBeNull();
  });

  it("gives every solver of a fixed-point task the same, and never less than 0", async () => {
    await world({ minPoints: "100", decrement: "0" });
    const [a, b, c] = [await member("a"), await member("b"), await member("c")];
    await open(b); await open(c);
    expect([await solve(a), await solve(b), await solve(c)].map((result) => result.ok && result.points)).toEqual([100, 80, 80]);
    const low = await owner.mutation(create, { values: values({ maxPoints: "7", minPoints: "0", decrement: "7" }), publish: true });
    await open(b, low);
    await solve(a, low);
    expect(await solve(b, low)).toMatchObject({ points: 0, place: 2 });
  });

  it("costs nothing extra for wrong flags", async () => {
    await world();
    const a = await member("a");
    await open(a);
    await solve(a, id, "salah");
    expect(await solve(a)).toMatchObject({ points: 80 });
  });
});

describe("opening it", () => {
  it("returns the text, records one open however often it is asked, and keeps it readable, also after the task closes", async () => {
    await world();
    const a = await member("a");
    const answers = await Promise.all([open(a), open(a), open(a)]);
    answers.push(await open(a));
    for (const answer of answers) expect(answer).toEqual({ text: TEXT, doc: null });
    expect(await opens()).toMatchObject([{ assignmentId: id, ownerId: a.id }]);
    await owner.mutation(setStatus, { id, revision: 0, status: "closed" });
    expect((await challenge(a)).tutorial).toEqual({ cost: 20, opened: true, text: TEXT, doc: null });
    expect(await open(a)).toEqual({ text: TEXT, doc: null });
    await expect(open(await member("b"))).rejects.toThrow("sudah ditutup");
  });

  it("is free after solving and changes neither the points nor first blood", async () => {
    await world();
    const [a, b] = [await member("a"), await member("b")];
    await solve(a); await solve(b);
    await owner.mutation(setStatus, { id, revision: 0, status: "closed" });
    expect((await challenge(a)).tutorial).toEqual({ cost: 20, opened: false, text: null, doc: null });
    expect(await open(a)).toEqual({ text: TEXT, doc: null });
    expect(await challenge(a)).toMatchObject({ pointsNow: 98, mine: { points: 100, withTutorial: false }, firstBlood: { you: true }, tutorial: { text: TEXT } });
    await t.mutation(rebuildBoard, {});
    expect(await challenge(a)).toMatchObject({ mine: { points: 100 }, firstBlood: { you: true } });
  });

  it("never gives both the text before solving and full points when opening races a correct flag", async () => {
    await world();
    for (const name of ["a", "b", "c", "d"]) {
      const who = await member(name);
      // Both read before either commits, so whichever commits second must run again and see the other.
      let waiting = 0;
      const both = Promise.withResolvers<void>();
      const attempts = { open: 0, solve: 0 };
      const held = <T,>(kind: keyof typeof attempts, work: (ctx: Parameters<typeof openTutorial.handler>[0]) => Promise<T>) => mutation({
        args: schema.Object({}), handler: async (ctx) => {
          const result = await work(ctx);
          if (++attempts[kind] === 1) { if (++waiting === 2) both.resolve(); await both.promise; }
          return result;
        },
      });
      const [text, solved] = await Promise.all([
        who.mutation(held("open", (ctx) => openTutorial.handler(ctx, { assignmentId: id })), {}),
        who.mutation(held("solve", (ctx) => submitFlag.handler(ctx, { assignmentId: id, flag: FLAG })), {}),
      ]);
      expect(text.text).toBe(TEXT);
      const [row] = await t.run((tx) => tx.select().from(flagSolves).where(eq(flagSolves.ownerId, who.id)));
      const full = 101 - row.place;
      // Full points only when the open ran again after the solve, which makes it a free one.
      if (row.withTutorial) { expect(attempts.solve).toBeGreaterThan(1); expect(row.points).toBe(full - 20); }
      else { expect(attempts.open).toBeGreaterThan(1); expect(row.points).toBe(full); }
      expect(solved).toMatchObject({ ok: true, points: row.points });
    }
  });

  it("refuses staff, other audiences, drafts, overdue tasks and tasks without one, and records nothing", async () => {
    await world();
    const a = await member("a"), core = await member("core");
    await t.run((tx) => tx.update(memberProfiles).set({ memberType: "core" }).where(eq(memberProfiles.ownerId, core.id)));
    for (const staff of [owner, await holder("pengelola", "assignments.manage"), await holder("penilai", "assignments.review")]) await expect(open(staff)).rejects.toThrow("dibuka oleh member");
    await expect(open(core)).rejects.toThrow("Tugas tidak ditemukan");
    await expect(t.mutation(openTutorial, { assignmentId: id })).rejects.toThrow();
    const draft = await owner.mutation(create, { values: values(), publish: false });
    await expect(open(a, draft)).rejects.toThrow("Tugas tidak ditemukan");
    const plain = await owner.mutation(create, { values: values({ tutorial: undefined }), publish: true });
    await expect(open(a, plain)).rejects.toThrow("tidak punya tutorial");
    const graded = await owner.mutation(create, { values: { ...values(), flag: undefined }, publish: true });
    await expect(open(a, graded)).rejects.toThrow("Tugas tidak ditemukan");
    await t.run((tx) => tx.update(assignments).set({ dueAt: Date.now() - hour }).where(eq(assignments.id, id)));
    await expect(open(a)).rejects.toThrow("Tenggat tugas ini sudah lewat");
    expect(await opens()).toEqual([]);
  });
});

describe("who reads it", () => {
  it("is in no response to a member who hasn't opened it, or to staff who only review", async () => {
    await world();
    const [a, b] = [await member("a"), await member("b")];
    const reviewer = await holder("penilai", "assignments.review");
    await open(b);
    const seen = async (who: Account) => JSON.stringify([
      await who.query(get, { id }), await who.query(list, {}), await who.query(mine, { status: "published", page: 1, pageSize: 25 }), await who.query(board, {}),
    ]);
    const before = await seen(a);
    expect(before).not.toContain(TEXT);
    expect(JSON.stringify([await solve(a, id, "salah"), await solve(a)])).not.toContain(TEXT);
    expect(await seen(a)).not.toContain(TEXT);
    expect(await seen(reviewer)).not.toContain(TEXT);
    expect(JSON.stringify(await reviewer.query(solves, { id, search: "", page: 1, pageSize: 25 }))).not.toContain(TEXT);
    expect(await seen(b)).toContain(TEXT);
  });

  it("is read and edited by staff without an open; a form without the field keeps it, an empty one removes it", async () => {
    await world();
    const manager = await holder("pengelola", "assignments.manage"), a = await member("a");
    expect(await manager.query(get, { id })).toMatchObject({ tutorial: { text: TEXT, doc: null }, challenge: { tutorial: { opened: false, text: null } } });
    const doc = JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Versi baru." }] }] });
    const edit = { id, revision: 0, values: values({ tutorial: "", tutorialDoc: doc }) };
    await manager.mutation(update, edit);
    await manager.mutation(update, edit); // A retry of that save is not a conflict, but another text is.
    await expect(manager.mutation(update, { ...edit, values: values() })).rejects.toThrow("berubah di tab");
    await manager.mutation(update, { id, revision: 1, values: values({ tutorial: undefined }) });
    await manager.mutation(update, { id, revision: 2, values: { ...values(), flag: undefined } });
    expect((await manager.query(get, { id }))!.tutorial).toEqual({ text: "Versi baru.", doc });
    await expect(manager.mutation(update, { id, revision: 3, values: values({ tutorial: "x".repeat(6001) }) })).rejects.toThrow("Lengkapi isian flag");
    expect(await opens()).toEqual([]);
    // Once removed, whoever opened it still pays; nobody else sees that there was one.
    await open(a);
    await manager.mutation(update, { id, revision: 3, values: values({ tutorial: " " }) });
    expect((await manager.query(get, { id }))!.tutorial).toBeNull();
    expect(await challenge(a)).toMatchObject({ pointsNow: 80, tutorial: { opened: true, text: null } });
    expect((await challenge(await member("b"))).tutorial).toBeNull();
  });
});

describe("first blood", () => {
  it("goes to the first solver without the tutorial, in the live summary, the stored board and the staff list", async () => {
    await world();
    const [a, b, c] = [await member("a"), await member("b"), await member("c")];
    const everywhere = async (expected: { name: string; you: boolean } | null) => {
      await t.run((tx) => tx.delete(flagTaskStats));
      expect((await challenge(c)).firstBlood).toEqual(expected); // Counted live, before a rebuild.
      await t.mutation(rebuildBoard, {});
      expect(await t.run((tx) => tx.select().from(flagTaskStats))).toHaveLength(1);
      expect((await challenge(c)).firstBlood).toEqual(expected);
    };
    setSystemTime(new Date());
    await open(a); await solve(a);
    await everywhere(null);
    setSystemTime(Date.now() + 1000); await solve(b);
    setSystemTime(Date.now() + 1000); await solve(c);
    await everywhere({ name: "Nama B.", you: false });
    expect((await a.query(board, {})).entries.map((row) => [row.name, row.points, row.firstBloods])).toEqual([["Nama B.", 99, 1], ["Nama C.", 98, 0], ["Nama A.", 80, 0]]);
    const staff = await owner.query(solves, { id, search: "", page: 1, pageSize: 25 });
    expect(staff!.rows.map((row) => [row.order, row.withTutorial, row.firstBlood])).toEqual([[1, true, false], [2, false, true], [3, false, false]]);
    // A deactivated or deleted first solver passes it on, still skipping tutorial solvers.
    await t.run((tx) => tx.update(memberProfiles).set({ deactivatedAt: Date.now() }).where(eq(memberProfiles.ownerId, b.id)));
    await everywhere({ name: "Nama C.", you: true });
  });
});

it("removes opens with a deleted account, and the tutorial and its opens with a deleted task", async () => {
  await world();
  const [a, b] = [await member("a"), await member("b")];
  await open(a); await open(b);
  expect(await owner.mutation(deleteAccount, { ownerId: a.id, confirmName: "Nama a" })).toMatchObject({ tutorialOpens: 1 });
  expect((await opens()).map((row) => row.ownerId)).toEqual([b.id]);
  await owner.mutation(remove, { id, revision: 0 });
  expect([await opens(), await t.run((tx) => tx.select().from(assignmentTutorials))]).toEqual([[], []]);
});
