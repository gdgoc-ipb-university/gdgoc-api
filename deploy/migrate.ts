import { migrate } from "drizzle-orm/bun-sql/migrator";
import { loadConfig } from "../src/config";
import { createDb } from "../src/db/client";

const target = process.argv[2];
if (target !== "staging" && target !== "production") throw new Error("Expected production or staging");
if (target === "staging" && process.env.DISCORD_ROLE_IDS?.trim()) throw new Error("Keep DISCORD_ROLE_IDS unset on staging");
const config = loadConfig(process.env);
const db = createDb(config.databaseUrl, { max: 1 });
try {
  await migrate(db, { migrationsFolder: "drizzle" });
} finally {
  await db.$client.close();
}
