import { SQL } from "bun";
import { loadConfig } from "./config";
import { createDb } from "./db/client";
import { jobAlerts } from "./jobs/alerts";
import { createBoss, startWorker } from "./jobs/worker";

// The worker process (#5): scheduled runs, once however many API processes run. pg-boss keeps the schedule in
// Postgres and sends each run once, so a second worker would only share the work.

const config = loadConfig(process.env);
const db = createDb(config.databaseUrl);
const queueClient = new SQL({ url: config.databaseUrl, max: 4 });
const boss = createBoss(queueClient);
boss.on("error", (error) => console.error("pg-boss:", error));
await boss.start();
const left = await startWorker(boss, { deps: { db, config, boss }, alert: jobAlerts(db, config) });
for (const spec of left) console.warn(`Cron ${spec.name} is not scheduled: no handler yet (${spec.owner})`);
// The deployment health check waits until pg-boss and the handlers have started.
if (process.env.NOTIFY_SOCKET && !Bun.spawnSync(["systemd-notify", "--ready"]).success) {
  throw new Error("Could not signal worker readiness");
}
console.log("gdgoc-api worker started");

async function stop() {
  await boss.stop({ graceful: true, timeout: 30_000 });
  await queueClient.close();
  await db.$client.close();
  process.exit(0);
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
