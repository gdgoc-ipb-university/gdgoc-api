import { app } from "./app";
import { loadConfig } from "./config";

const config = loadConfig(process.env);
// Loopback only: the Cloudflare tunnel on the same host is the way in, so `cf-connecting-ip` can be trusted (#3).
app.listen({ hostname: "127.0.0.1", port: config.port });
console.log(`gdgoc-api listening on 127.0.0.1:${config.port}`);
