import { migrate } from "drizzle-orm/bun-sql/migrator";
import { loadConfig } from "../src/config";
import { createDb } from "../src/db/client";
import { checkTarget } from "./target";

checkTarget(process.argv[2], process.env.DISCORD_ROLE_IDS);
const config = loadConfig(process.env);
const db = createDb(config.databaseUrl, { max: 1 });
try {
  await migrate(db, { migrationsFolder: "drizzle" });
} finally {
  await db.$client.close();
}
