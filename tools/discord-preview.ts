import { loadConfig } from "../src/config";
import { createDb } from "../src/db/client";
import { runAction } from "../src/functions";
import { preview } from "../src/modules/discord/preview";

const [key, roleId] = process.argv.slice(2);
if (!key || !roleId) throw new Error("Usage: bun tools/discord-preview.ts <key> <roleId>");
const config = loadConfig(process.env);
const db = createDb(config.databaseUrl, { max: 2 });
try {
  console.log(JSON.stringify(await runAction({ config, db }, null, preview, { key, roleId })));
} finally {
  await db.$client.close();
}
