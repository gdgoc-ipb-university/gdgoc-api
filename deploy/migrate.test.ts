import { expect, it } from "bun:test";
import { testDatabase } from "../test/db";

it("accepts an already migrated test database and refuses staging role IDs", async () => {
  const fixture = await testDatabase();
  try {
    const [row] = await fixture.db.$client`select current_database() as name`;
    const url = new URL(process.env.DATABASE_URL!);
    url.pathname = "/" + row.name;
    const run = async (roles: string) => {
      const child = Bun.spawn([process.execPath, "deploy/migrate.ts", "staging"], {
        env: {
          DATABASE_URL: url.toString(), SITE_URL: "https://example.test", DISCORD_ROLE_IDS: roles,
          BETTER_AUTH_SECRET: "a-test-secret-only-for-the-disposable-fixture",
        },
        stdout: "ignore", stderr: "pipe",
      });
      const [code, message] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      return { code, message };
    };
    expect((await run("")).code).toBe(0);
    expect(await run("member=123")).toMatchObject({ code: 1, message: expect.stringContaining("Keep DISCORD_ROLE_IDS unset on staging") });
  } finally { await fixture.drop(); }
});
