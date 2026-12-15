import { defineConfig } from "drizzle-kit";

// `bun run db:generate` writes a migration into drizzle/ from the schema; deploys and the tests apply them in order.
// Columns are named in camelCase in TypeScript and snake_case in Postgres (`ownerId` → `owner_id`), here and in
// createDb, so the two never disagree.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema/index.ts",
  out: "./drizzle",
  casing: "snake_case",
});
