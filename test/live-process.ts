import { createApp } from "../src/app";
import { createDb } from "../src/db/client";
import { listenLive } from "../src/live/notices";
import { testConfig } from "./config";

// A second API process on an OS-selected port, reading the same disposable database as the test.
const config = testConfig({ DATABASE_URL: process.env.DATABASE_URL! });
const db = createDb(config.databaseUrl);
const app = createApp({ config, db });
const stop = await listenLive(db, (topic, message) => app.server?.publish(topic, message));
app.onStop(stop).listen({ hostname: "127.0.0.1", port: 0 });
process.send!(app.server!.port);
