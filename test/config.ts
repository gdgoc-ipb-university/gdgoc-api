import { type Config, loadConfig } from "../src/config";

/** A configuration for tests: the required variables with test values, plus whatever the test sets. */
export function testConfig(env: Record<string, string> = {}): Config {
  return loadConfig({
    DATABASE_URL: "postgres://unused", SITE_URL: "http://localhost:3104",
    BETTER_AUTH_SECRET: "test-secret-that-is-long-enough-for-better-auth", ...env,
  });
}
