import { afterAll, beforeAll, expect, it } from "bun:test";
import { sql } from "drizzle-orm";
import type { PgBoss } from "pg-boss";
import { testConfig } from "../../test/config";
import { type TestDatabase, testDatabase } from "../../test/db";
import { accessLog, viewAs } from "../db/schema/members";
import type { JobHandler } from "./handlers";
import { type CronName, crons } from "./schedule";
import { setCronsPaused } from "./switch";
import { createBoss, type RunEvent, startWorker } from "./worker";

// The worker against a real pg-boss in this file's own database. Runs are sent with the data a schedule sends
// (`trigger: "cron"`), so nothing waits for a clock minute; each test waits on the run event it expects.

let database: TestDatabase;
let boss: PgBoss;
const config = testConfig();
const spec = (name: CronName, retryLimit = 0) => ({ ...crons.find((row) => row.name === name)!, retryLimit });
const counts = { rebuild: 0, purge: 0 };
const alerts: { name: string; error: unknown; attempts: number }[] = [];
const waiters: { event: RunEvent; resolve: () => void }[] = [];
function next(name: string, outcome: RunEvent["outcome"]) {
  const { promise, resolve } = Promise.withResolvers<void>();
  waiters.push({ event: { name, outcome }, resolve });
  return promise;
}
let left: { name: string }[];

beforeAll(async () => {
  database = await testDatabase();
  boss = createBoss(database.db.$client);
  boss.on("error", () => {}); // the failing handler below is expected
  await boss.start();
  // A schedule from an earlier start for a cron that has no handler any more.
  await boss.createQueue("bogorRun.pruneRuns");
  await boss.schedule("bogorRun.pruneRuns", "41 20 * * *");
  const handlers: Partial<Record<CronName, JobHandler>> = {
    "memberCounts.rebuild": async () => { counts.rebuild += 1; },
    "gogo.purge": async () => { counts.purge += 1; throw new Error("Voyage answered 503"); },
  };
  left = await startWorker(boss, {
    deps: { db: database.db, config }, alert: async (name, error, attempts) => { alerts.push({ name, error, attempts }); },
    crons: [spec("memberCounts.rebuild"), spec("gogo.purge", 1), spec("bogorRun.pruneRuns")], handlers,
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

it("caps simultaneous file checks without serializing the queue", async () => {
  const isolated = await testDatabase();
  const queue = createBoss(isolated.db.$client);
  const firstPair = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), complete = Promise.withResolvers<void>();
  let active = 0, peak = 0, total = 0;
  try {
    await queue.start();
    const settings = testConfig({ LEAGUE_VERIFICATION_CONCURRENCY: "2" });
    await startWorker(queue, { deps: { db: isolated.db, config: settings }, crons: [], alert: async () => {},
      handlers: { "leagueUploads.verify": async () => {
        peak = Math.max(peak, ++active);
        if (active === 2) firstPair.resolve();
        await release.promise;
        active--;
        if (++total === 5) complete.resolve();
      } },
    });
    for (let n = 0; n < 5; n++) await queue.send("leagueUploads.verify", { n });
    await firstPair.promise;
    release.resolve();
    await complete.promise;
    expect(peak).toBe(2);
  } finally {
    release.resolve();
    await queue.stop({ graceful: false, close: false });
    await isolated.drop();
  }
});

it("refuses unsafe verification pool settings", () => {
  for (const value of ["0", "-2", "1.5", "65", "many"]) expect(() => testConfig({ LEAGUE_VERIFICATION_CONCURRENCY: value })).toThrow("LEAGUE_VERIFICATION_CONCURRENCY");
  for (const value of ["0", "-1", "0.1", "many"]) expect(() => testConfig({ LEAGUE_VERIFICATION_ALERT_MINUTES: value })).toThrow("LEAGUE_VERIFICATION_ALERT_MINUTES");
});

it("schedules each cron with a handler in UTC, and unschedules the rest", async () => {
  expect(left.map(({ name }) => name)).toEqual(["bogorRun.pruneRuns"]);
  const schedules = (await boss.getSchedules()).map(({ name, cron, timezone }) => ({ name, cron, timezone }));
  expect(schedules.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
    { name: "gogo.purge", cron: "53 20 * * *", timezone: "UTC" },
    { name: "memberCounts.rebuild", cron: "13 21 * * *", timezone: "UTC" },
  ]);
});

it("does nothing on a scheduled run while paused, runs one sent by hand, and resumes without a restart", async () => {
  const name = "memberCounts.rebuild";
  await setCronsPaused(database.db, true, "test", "the move");
  let ran = next(name, "skipped");
  await boss.send(name, { trigger: "cron" });
  await ran;
  expect(counts.rebuild).toBe(0);
  ran = next(name, "done");
  await boss.send(name, { trigger: "manual" });
  await ran;
  expect(counts.rebuild).toBe(1);
  await setCronsPaused(database.db, false, "test");
  ran = next(name, "done");
  await boss.send(name, { trigger: "cron" });
  await ran;
  expect(counts.rebuild).toBe(2);
});

it("retries a failing run, and alerts the incident channel once, on its last try", async () => {
  const name = "gogo.purge";
  const first = next(name, "failed"), last = next(name, "failed");
  await boss.send(name, { trigger: "cron" });
  await first;
  await last;
  expect(counts.purge).toBe(2);
  expect(alerts).toEqual([{ name, error: expect.objectContaining({ message: "Voyage answered 503" }), attempts: 2 }]);
});

it("runs a cron by hand from the CLI while paused, and the CLI's pause is the worker's", async () => {
  const [{ name: databaseName }] = await database.db.execute<{ name: string }>(sql`select current_database() as name`);
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = `/${databaseName}`;
  const env = { ...process.env, DATABASE_URL: url.toString(), SITE_URL: config.siteUrl, BETTER_AUTH_SECRET: config.betterAuthSecret };
  const cli = async (...args: string[]) => {
    const child = Bun.spawn(["bun", "tools/crons.ts", ...args], { env, stdout: "pipe", stderr: "pipe" });
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return { out, code };
  };
  expect((await cli("pause", "rehearsal")).code).toBe(0);
  expect((await cli("status")).out).toContain("Crons are PAUSED.");
  await database.db.insert(viewAs).values({ sessionId: "s", actorId: "staff", mode: "role", detail: "role:", reason: "Tiket pendaftaran", startedAt: 1, expiresAt: 2 });
  expect(await cli("run", "viewAs.expireDue")).toEqual({ out: "viewAs.expireDue done: 1\n", code: 0 });
  expect(await database.db.select({ to: accessLog.to }).from(accessLog)).toEqual([{ to: "expired" }]);
  expect((await cli("run", "gogo.purge")).code).toBe(0);
  expect((await cli("run", "not-a-cron")).code).toBe(1);
  expect((await cli("resume")).code).toBe(0);
  expect((await cli("status")).out).toContain("Crons are running.");
});
