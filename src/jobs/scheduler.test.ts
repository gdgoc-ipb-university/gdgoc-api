import { afterAll, beforeAll, expect, it } from "bun:test";
import { sql } from "drizzle-orm";
import { t } from "elysia";
import type { PgBoss } from "pg-boss";
import { testConfig } from "../../test/config";
import { type TestDatabase, testDatabase } from "../../test/db";
import { type FunctionDeps, mutation, runMutation } from "../functions";
import type { JobName } from "./queues";
import { crons } from "./schedule";
import { setCronsPaused } from "./switch";
import { createBoss, type RunEvent, startWorker } from "./worker";

// `ctx.scheduler` against a real pg-boss: jobs sent from a mutation exist only if it commits, and the worker runs them.

let database: TestDatabase;
let boss: PgBoss;
let deps: FunctionDeps;
const config = testConfig();
// A one-off job of this test's own; the real table (queues.ts) has none until a module ports one.
const echo = "test.echo" as JobName;
const received: Record<string, unknown>[] = [];
let rebuilds = 0;
const waiters: { event: RunEvent; resolve: () => void }[] = [];
function next(name: string, outcome: RunEvent["outcome"]) {
  const { promise, resolve } = Promise.withResolvers<void>();
  waiters.push({ event: { name, outcome }, resolve });
  return promise;
}

const send = mutation({
  args: t.Object({ name: t.String(), delayMs: t.Number(), fail: t.Boolean() }), internal: true,
  handler: async (ctx, { name, delayMs, fail }) => {
    const id = await ctx.scheduler.runAfter(delayMs, name as JobName, { n: 1 });
    if (fail) throw new Error("the mutation failed after sending");
    return id;
  },
});
const stateOf = mutation({ args: t.Object({ id: t.String() }), internal: true, handler: (ctx, { id }) => ctx.scheduler.state(echo, id) });
const cancel = mutation({ args: t.Object({ id: t.String() }), internal: true, handler: (ctx, { id }) => ctx.scheduler.cancel(echo, id) });
const echoJobs = async () => {
  const [{ count }] = await database.db.execute<{ count: number }>(sql`select count(*)::int as count from pgboss.job where name = ${echo}`);
  return count;
};

beforeAll(async () => {
  database = await testDatabase();
  boss = createBoss(database.db.$client);
  await boss.start();
  deps = { db: database.db, config, boss };
  await startWorker(boss, {
    deps, alert: async () => {},
    crons: [{ ...crons.find((row) => row.name === "memberCounts.rebuild")!, retryLimit: 0 }],
    jobs: [{ name: echo, what: "echo its data", owner: "#5", retryLimit: 0 }],
    handlers: {
      [echo]: async (_ctx, data) => { received.push(data); },
      "memberCounts.rebuild": async () => { rebuilds += 1; },
    },
    pollingIntervalSeconds: 0.5, retryDelaySeconds: 0,
    onRun: (event) => {
      const index = waiters.findIndex(({ event: wanted }) => wanted.name === event.name && wanted.outcome === event.outcome);
      if (index >= 0) waiters.splice(index, 1)[0]!.resolve();
    },
  });
});
afterAll(async () => {
  await boss?.stop({ graceful: false, close: false });
  await database?.drop();
});

it("runs a job a committed mutation sent, with its data", async () => {
  const ran = next(echo, "done");
  await runMutation(deps, null, send, { name: echo, delayMs: 0, fail: false });
  await ran;
  expect(received).toEqual([{ n: 1 }]);
});

it("leaves no job behind when the mutation that sent it fails", async () => {
  const before = await echoJobs();
  await expect(runMutation(deps, null, send, { name: echo, delayMs: 0, fail: true })).rejects.toThrow("the mutation failed after sending");
  expect(await echoJobs()).toBe(before);
});

it("reads a waiting job's state and cancels it", async () => {
  const id = await runMutation(deps, null, send, { name: echo, delayMs: 60 * 60_000, fail: false });
  expect(await runMutation(deps, null, stateOf, { id })).toBe("pending");
  await runMutation(deps, null, cancel, { id });
  expect(await runMutation(deps, null, stateOf, { id })).toBe("canceled");
});

it("pauses a cron's own continuation but never a one-off job", async () => {
  await setCronsPaused(database.db, true, "test", "the move");
  const skipped = next("memberCounts.rebuild", "skipped"), done = next(echo, "done");
  await runMutation(deps, null, send, { name: "memberCounts.rebuild", delayMs: 0, fail: false });
  await runMutation(deps, null, send, { name: echo, delayMs: 0, fail: false });
  await Promise.all([skipped, done]);
  expect(rebuilds).toBe(0);
  expect(received).toHaveLength(2);
  await setCronsPaused(database.db, false, "test");
});

it("refuses to send without a job queue, and the mutation fails with it", async () => {
  await expect(runMutation({ db: database.db, config }, null, send, { name: echo, delayMs: 0, fail: false })).rejects.toThrow("No job queue in this process");
});
