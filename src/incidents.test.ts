import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { ALERT_WINDOW_MS } from "../packages/shared/src/lib/incident-alert";
import { type TestDatabase, testDatabase } from "../test/db";
import { write } from "./db/write";
import { claimAlert } from "./incidents";

// Ported from gdgoc-web convex/incidents.test.ts, case by case.

const start = Date.UTC(2026, 10, 14, 5, 0, 0);

let t: TestDatabase;
beforeAll(async () => {
  t = await testDatabase();
});
afterAll(() => t.drop());

describe("incident alert throttle table", () => {
  it("posts a key once per window and carries the held-back count to the next post", async () => {
    const claim = (at: number, held: number, ips: string[] = [], ip: string | null = null, key = "/api/auth/convex/jwks 429") =>
      write(t.db, (tx) => claimAlert(tx, { key, held, ips, ip }, at));
    expect(await claim(start, 0, [], "203.0.113.1")).toEqual({ post: true, suppressed: 0, heldIps: [] });
    expect(await claim(start + 60_000, 7, ["203.0.113.2"], "203.0.113.3")).toEqual({ post: false, suppressed: 0, heldIps: [] });
    expect(await claim(start + 120_000, 2, ["203.0.113.2"], "2001:db8::4")).toEqual({ post: false, suppressed: 0, heldIps: [] });
    // The posting failure's own IP goes on its IP line, not in the held-back list.
    expect(await claim(start + ALERT_WINDOW_MS, 3, ["198.51.100.5"], "198.51.100.6")).toEqual({
      post: true, suppressed: 7 + 1 + 2 + 1 + 3, heldIps: ["203.0.113.2", "203.0.113.3", "2001:db8::4", "198.51.100.5"],
    });
    expect(await claim(start + ALERT_WINDOW_MS + 60_000, 0, [], "198.51.100.7")).toEqual({ post: false, suppressed: 0, heldIps: [] });
    expect(await claim(start + 2 * ALERT_WINDOW_MS, 0)).toEqual({ post: true, suppressed: 1, heldIps: ["198.51.100.7"] });
    expect(await claim(start, 0, [], null, "/api/auth/get-session 500")).toEqual({ post: true, suppressed: 0, heldIps: [] });
  });

  it("keeps one row when two processes claim a new key at once", async () => {
    const claim = () => write(t.db, (tx) => claimAlert(tx, { key: "/api/auth/ok 500", held: 0, ips: [], ip: null }, start));
    const results = await Promise.all([claim(), claim()]);
    expect(results.filter((result) => result.post)).toHaveLength(1);
  });
});
