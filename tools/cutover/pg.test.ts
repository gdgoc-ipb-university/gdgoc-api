import { expect, it } from "bun:test";
import { SQL } from "bun";
import { eq } from "drizzle-orm";
import { testConfig } from "../../test/config";
import { type TestDatabase, testDatabase } from "../../test/db";
import { leagueUploads } from "../../src/db/schema/league";
import { createBoss, startWorker } from "../../src/jobs/worker";

// A runtime login of its own and the admin login, as the controller passes them to tools/cutover/pg.ts.
async function cutover({ db }: TestDatabase) {
  const role = "cutover_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new SQL({ url: process.env.DATABASE_URL!, max: 1 });
  await admin`create role ${admin(role)} login`;
  const [row] = await db.$client`select current_database() as name`;
  const migration = new URL(process.env.DATABASE_URL!);
  if (migration.hostname === "localhost") migration.hostname = "127.0.0.1";
  migration.pathname = "/" + row.name;
  const runtime = new URL(migration);
  runtime.username = role;
  const env = { DATABASE_URL: runtime.href, MIGRATION_DATABASE_URL: migration.href };
  return {
    role, admin, migration,
    run(action: string) {
      const result = Bun.spawnSync([process.execPath, "tools/cutover/pg.ts", action], { env });
      expect(result.stderr.toString() + result.stdout.toString()).toBe("");
      return result.exitCode;
    },
    // Leaves this process's event loop free for an in-process worker.
    async drain() {
      const child = Bun.spawn([process.execPath, "tools/cutover/pg.ts", "drain"], { env, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(err + out).toBe("");
      return code;
    },
    async close() {
      await admin`drop role if exists ${admin(role)}`;
      await admin.close();
    },
  };
}

it("rejects queued work and surviving sessions even after the runtime role loses LOGIN", async () => {
  const database = await testDatabase();
  const { db, drop } = database;
  const pg = await cutover(database);
  const { run, admin, migration, role } = pg;
  const boss = createBoss(db.$client, { sendOnly: true });
  try {
    await boss.start();
    await boss.createQueue("cutover.oneoff");
    expect(run("pause")).toBe(0);
    expect(run("ready")).toBe(0);
    expect(run("resume")).toBe(0);
    expect(run("ready")).toBe(1);
    expect(run("pause")).toBe(0);
    expect(run("drain")).toBe(0);
    const job = await boss.send("cutover.oneoff", {});
    expect(run("fence")).toBe(0);
    const [login] = await admin`select rolcanlogin from pg_roles where rolname=${role}`;
    expect(login.rolcanlogin).toBe(false);
    expect(run("verify")).toBe(1);
    await boss.stop({ graceful: false, close: false });
    await db.$client.close();
    expect(run("verify")).toBe(1);
    const cleanup = new SQL({ url: migration.href, max: 1 });
    try {
      await cleanup`delete from pgboss.job where id=${job}`;
      expect(run("verify")).toBe(1);
    } finally { await cleanup.close(); }
    expect(run("verify")).toBe(0);
  } finally {
    await boss.stop({ graceful: false, close: false });
    await drop();
    await pg.close();
  }
});

it("runs settled delayed upload cleanup once and refuses unsettled, recent, unknown or failed work", async () => {
  const database = await testDatabase();
  const { db, drop } = database;
  const pg = await cutover(database);
  const boss = createBoss(db.$client);
  boss.on("error", () => {});
  const purged: string[] = [];
  const key = (scope: string) => `league/${scope}/${crypto.randomUUID()}`;
  const upload = (key: string, status: "pending" | "stored" | "rejected") => db.insert(leagueUploads).values({
    teamId: "team", season: "2026", field: "poster", format: "png", key, name: "poster.png", type: "image/png", size: 1,
    status, createdBy: "captain", createdAt: Date.now() });
  // As objects.ts schedules them: an hour ahead.
  const purge = async (keys: unknown[], name = "leagueDocuments.purge") =>
    (await boss.send(name, { keys, trigger: "job" }, { startAfter: new Date(Date.now() + 3_600_000) }))!;
  // Older than every signed URL for its object.
  const age = (id: string) => db.$client`update pgboss.job set created_on = created_on - interval '7 minutes' where id = ${id}`;
  const state = async (id: string) => (await db.$client`select state, start_after > now() as delayed from pgboss.job where id = ${id}`)[0];
  try {
    await boss.start();
    // Works only the purge queue; every other queue keeps its jobs.
    await startWorker(boss, {
      deps: { db, config: testConfig() }, alert: async () => {}, crons: [], pollingIntervalSeconds: 0.5, retryDelaySeconds: 0,
      handlers: { "leagueDocuments.purge": async (_, data) => { purged.push(...data.keys as string[]); } },
    });

    // A stored upload's incoming object, a rejected upload's, a download alias and a still pending upload's.
    const [incoming, rejected, alias, pending, kept] = [key("incoming"), key("incoming"), key("download"), key("incoming"), key("verified")];
    await upload(kept, "stored");
    await upload(rejected, "rejected");
    await upload(pending, "pending");
    const early = [await purge([incoming, alias]), await purge([rejected])];
    const unsettled = await purge([pending]);
    for (const id of [...early, unsettled]) await age(id);
    expect(await pg.drain()).toBe(1);
    expect(await state(unsettled)).toEqual({ state: "created", delayed: true });
    await db.update(leagueUploads).set({ status: "rejected" }).where(eq(leagueUploads.key, pending));
    expect(await pg.drain()).toBe(0);
    for (const id of [...early, unsettled]) expect((await state(id)).state).toBe("completed");
    expect(purged.toSorted()).toEqual([incoming, alias, rejected, pending].toSorted());

    // A kept copy, a key that isn't temporary, a malformed payload and another queue's delayed job each block, and so
    // does an object a signed URL may still reach until that URL expires.
    const blocked: [unknown[], string?][] = [[[kept]], [["league/ABC123/poster.png"]], [[key("incoming"), 7]],
      [[key("verified")], "discordRoles.sync"]];
    for (const [keys, name = "leagueDocuments.purge"] of blocked) {
      const id = await purge(keys, name);
      await age(id);
      expect(await pg.drain()).toBe(1);
      expect(await state(id)).toEqual({ state: "created", delayed: true });
      await boss.cancel(name, id);
    }
    const recent = await purge([key("incoming")]);
    expect(await pg.drain()).toBe(1);
    expect(await state(recent)).toEqual({ state: "created", delayed: true });
    await age(recent);
    expect(await pg.drain()).toBe(0);
    expect((await state(recent)).state).toBe("completed");

    // A failed job's effect would be lost.
    const failed = (await boss.send("leaguePayments.create", { trigger: "job" }))!;
    await boss.fail("leaguePayments.create", failed);
    expect((await state(failed)).state).toBe("failed");
    expect(await pg.drain()).toBe(1);
    await db.$client`delete from pgboss.job where id = ${failed}`;

    // Rerunning finds nothing to do and runs nothing twice.
    expect(await pg.drain()).toBe(0);
    expect(await pg.drain()).toBe(0);
    expect(purged.length).toBe(5);
    expect(new Set(purged).size).toBe(5);
  } finally {
    await boss.stop({ graceful: false, close: false });
    await drop();
    await pg.close();
  }
}, 60_000);
