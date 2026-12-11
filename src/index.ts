import { createApp } from "./app";
import { loadConfig } from "./config";
import { createDb } from "./db/client";

const config = loadConfig(process.env);
const db = createDb(config.databaseUrl);
// Loopback only: the Cloudflare tunnel on the same host is the way in (src/auth/client-ip.ts).
createApp({ db, config }).listen({ hostname: "127.0.0.1", port: config.port });
console.log(`gdgoc-api listening on 127.0.0.1:${config.port}`);
