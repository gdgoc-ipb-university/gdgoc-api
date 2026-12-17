// Run migrations once per invocation. PostgreSQL copies the pristine database for
// each fixture, so concurrent writes, DDL and rollbacks remain isolated.
import { testDatabase } from "./db";

const template = await testDatabase(null);
try {
  // CREATE DATABASE ... TEMPLATE requires the source to have no open sessions.
  await template.db.$client.close();
  const tests = Bun.spawn([process.execPath, "test", ...process.argv.slice(2)], {
    env: { ...process.env, TEST_DB_TEMPLATE: template.name },
    stdout: "inherit",
    stderr: "inherit",
  });
  process.exitCode = await tests.exited;
} finally {
  await template.drop();
}
