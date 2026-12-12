import { expect, it } from "bun:test";
import { SQL } from "bun";
import { testDatabase } from "../../test/db";
import { createBoss } from "../../src/jobs/worker";

it("rejects queued work and surviving sessions even after the runtime role loses LOGIN", async () => {
  const { db, drop } = await testDatabase();
  const role = "cutover_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new SQL({ url: process.env.DATABASE_URL!, max: 1 });
  const boss = createBoss(db.$client, { sendOnly: true });
  try {
    await admin`create role ${admin(role)} login`;
    const [row] = await db.$client`select current_database() as name`;
    const migration = new URL(process.env.DATABASE_URL!);
    if (migration.hostname === "localhost") migration.hostname = "127.0.0.1";
    migration.pathname = "/" + row.name;
    const runtime = new URL(migration);
    runtime.username = role;
    function run(action: string) {
      const result = Bun.spawnSync([process.execPath, "tools/cutover/pg.ts", action], {
        env: { DATABASE_URL: runtime.href, MIGRATION_DATABASE_URL: migration.href },
      });
      expect(result.stderr.toString() + result.stdout.toString()).toBe("");
      return result.exitCode;
    }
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
    await admin`drop role if exists ${admin(role)}`;
    await admin.close();
  }
});
