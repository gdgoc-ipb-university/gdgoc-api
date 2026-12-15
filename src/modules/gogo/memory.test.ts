import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { t } from "elysia";
import type { Fact } from "../../../packages/shared/src/lib/gogo";
import { dimensions, embedText, voyageUrl } from "../../../packages/shared/src/lib/gogo-memory";
import { testConfig } from "../../../test/config";
import { type TestDatabase, testDatabase } from "../../../test/db";
import { gogoFacts, gogoFactVectors, gogoState } from "../../db/schema/gogo";
import { mutation, type MutationCtx, runMutation } from "../../functions";
import { type JobCtx, jobHandlers } from "../../jobs/handlers";
import { createBoss, createQueues } from "../../jobs/worker";
import { daily, embedMissing, store } from "./memory";
import { deleteFact, insertFact, updateFact } from "./store";

const plain = (text: string): Fact => ({ kind: "fact", text, topic: "acara", source: "member", teacherId: null, triggers: [] });
const rule: Fact = { kind: "rule", text: "Kalau ada yang bilang imphnen, jawab: enggan ngoding", topic: "lelucon", source: "trusted", teacherId: "123456789012345678", triggers: ["imphnen"] };
const times = { pinned: false, createdAt: 1, lastUsedAt: 2 };
const embedding = Array.from({ length: dimensions }, (_, i) => i === 0 ? 1 : 0);
const calls: { url: string; body: { input: string[]; input_type: string; model: string; output_dimension: number } }[] = [];
const voyage = (async (url: RequestInfo | URL, init: RequestInit) => {
  const body = JSON.parse(String(init.body));
  calls.push({ url: String(url), body });
  return Response.json({ data: body.input.map((_: string, index: number) => ({ index, embedding })) });
}) as typeof fetch;

let database: TestDatabase, ctx: JobCtx;
beforeEach(async () => {
  database = await testDatabase();
  const boss = createBoss(database.db.$client, { sendOnly: true });
  await boss.start();
  await createQueues(boss);
  ctx = { db: database.db, config: testConfig({ VOYAGE_API_KEY: "test-only" }), boss, signal: new AbortController().signal };
  calls.length = 0;
});
afterEach(async () => { await ctx.boss!.stop({ graceful: false, close: false }); await database.drop(); });

const change = <T>(handler: (ctx: MutationCtx) => Promise<T>) => runMutation(ctx, null, mutation({ args: t.Object({}), handler }), {});
const add = (...facts: Fact[]) => change(async (tx) => {
  const ids = [];
  for (const fact of facts) ids.push((await insertFact(tx, fact, times)).id);
  return ids;
});
const vectors = () => ctx.db.select().from(gogoFactVectors);
const scheduled = () => ctx.db.$client`select data, start_after from pgboss.job where name = 'gogoMemory.embedMissing' order by start_after`;

it("embeds a new fact, re-embeds on edits and forgets its vector immediately on edit or delete", async () => {
  const original = plain("Komunitas ngoding bareng tiap Jumat sore");
  const [id] = await add(original);
  const current = async (tx: MutationCtx) => (await tx.db.select().from(gogoFacts).where(eq(gogoFacts.id, id)))[0];
  expect(await vectors()).toEqual([]);
  await embedMissing(ctx, {}, voyage);
  expect(calls).toEqual([{ url: voyageUrl, body: { input: [embedText(original)], model: "voyage-4", input_type: "document", output_dimension: 1024 } }]);
  expect(await vectors()).toMatchObject([{ factId: id, text: embedText(original) }]);
  await change(async (tx) => updateFact(tx, await current(tx), original, true));
  await embedMissing(ctx, {}, voyage);
  expect(calls).toHaveLength(1);
  const edit = plain("Komunitas ngoding bareng tiap Sabtu pagi");
  await change(async (tx) => updateFact(tx, await current(tx), edit, true));
  expect(await vectors()).toEqual([]);
  expect(await runMutation(ctx, null, store, { vectors: [{ factId: id, text: embedText(original), embedding }] })).toBe(0);
  await embedMissing(ctx, {}, voyage);
  expect(await vectors()).toMatchObject([{ text: embedText(edit) }]);
  await change(async (tx) => deleteFact(tx, await current(tx), Date.now()));
  expect(await vectors()).toEqual([]);
});

it("queues and embeds a batch once, in version order", async () => {
  await add(plain("Satu"), plain("Dua"), rule);
  expect(await scheduled()).toHaveLength(1);
  await embedMissing(ctx, {}, voyage);
  expect(calls).toHaveLength(1);
  expect(calls[0].body.input).toEqual(["acara: Satu", "acara: Dua", embedText(rule)]);
  expect(await vectors()).toHaveLength(3);
});

it("sends nothing without a key and the daily run catches up", async () => {
  await add(plain("Satu"), plain("Dua"));
  expect(await jobHandlers["gogoMemory.embedMissing"]!({ ...ctx, config: testConfig() }, {})).toMatchObject({ embedded: 0 });
  expect(await daily(ctx, voyage)).toEqual({ dropped: 0, embedded: 2 });
  expect(await vectors()).toHaveLength(2);
});

it("retries after 1, 5 and 30 minutes without logging any text, then waits for the daily run", async () => {
  await add(plain("Rahasia kecil komunitas"));
  const failure = (async () => new Response("down", { status: 503 })) as unknown as typeof fetch;
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    for (let attempt = 0; attempt <= 3; attempt++) await embedMissing(ctx, { attempt }, failure);
    const jobs = await scheduled();
    expect(jobs.map((job: { start_after: Date }) => Math.round((job.start_after.getTime() - jobs[0].start_after.getTime()) / 60_000))).toEqual([0, 1, 5, 30]);
    expect(warn.mock.calls.map(([line]) => line)).toEqual(["retrying in 1 min", "retrying in 5 min", "retrying in 30 min", "left for the daily run"]
      .map((suffix) => `gogo memory: embedding failed (server), ${suffix}`));
  } finally { warn.mockRestore(); }
  expect(await daily(ctx, voyage)).toEqual({ dropped: 0, embedded: 1 });
});

it("drops vectors even without a key when their facts are deleted or gone", async () => {
  const [id] = await add(plain("Satu"), plain("Dua"));
  await embedMissing(ctx, {}, voyage);
  await ctx.db.delete(gogoFacts).where(eq(gogoFacts.id, id));
  await ctx.db.update(gogoFacts).set({ deletedAt: 1 });
  expect(await jobHandlers["gogoMemory.daily"]!({ ...ctx, config: testConfig() }, {})).toMatchObject({ dropped: 2, embedded: 0 });
  expect(await vectors()).toEqual([]);
});

it("serializes two writers starting from an empty store", async () => {
  await Promise.all([add(plain("Satu")), add(plain("Dua"))]);
  expect(await ctx.db.select().from(gogoState)).toMatchObject([{ version: 2 }]);
  expect(await ctx.db.select().from(gogoFacts).orderBy(gogoFacts.version)).toMatchObject([{ version: 1 }, { version: 2 }]);
});
