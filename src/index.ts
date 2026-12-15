import { SQL } from "bun";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { createDb } from "./db/client";
import { listenLive } from "./live/notices";
import { createBoss, createQueues } from "./jobs/worker";

const config = loadConfig(process.env);
const db = createDb(config.databaseUrl);
// Mutations send jobs (`ctx.scheduler`); the worker process runs them.
const boss = createBoss(new SQL({ url: config.databaseUrl, max: 2 }), { sendOnly: true });
boss.on("error", (error) => console.error("pg-boss:", error));
await boss.start();
await createQueues(boss);
// Loopback only: the Cloudflare tunnel on the same host is the way in (src/auth/client-ip.ts).
const app = createApp({ db, config, boss });
const stopLive = await listenLive(db, (topic, message) => app.server?.publish(topic, message));
app.onStop(stopLive).listen({ hostname: "127.0.0.1", port: config.port });
console.log(`gdgoc-api listening on 127.0.0.1:${config.port}`);
