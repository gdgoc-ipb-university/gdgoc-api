import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { sql } from "drizzle-orm";
import { type TestDatabase, testDatabase } from "../../test/db";
import { isRetryable, write, WRITE_ATTEMPTS } from "./write";

let t: TestDatabase;
beforeAll(async () => {
  t = await testDatabase();
  await t.db.execute(sql`create table claims (seat int not null, who text not null)`);
});
afterAll(() => t.drop());

describe("write", () => {
  it("lets only one of two concurrent writers take the last seat", async () => {
    // The shape of first blood or a full team: read, decide, insert. The barrier holds each first attempt until both
    // have read, so both decide on the same empty table; the retry finds it already open and goes straight on.
    let reads = 0;
    const { promise: barrier, resolve: bothRead } = Promise.withResolvers<void>();
    const claim = (who: string) => write(t.db, async (tx) => {
      const [row] = await tx.execute<{ taken: number }>(sql`select count(*)::int as taken from claims where seat = 1`);
      if (++reads === 2) bothRead();
      await barrier;
      if (row!.taken > 0) return "full";
      await tx.execute(sql`insert into claims values (1, ${who})`);
      return "claimed";
    });
    expect((await Promise.all([claim("a"), claim("b")])).sort()).toEqual(["claimed", "full"]);
    const [count] = await t.db.execute<{ n: number }>(sql`select count(*)::int as n from claims`);
    expect(count!.n).toBe(1);
  });

  it("does not retry an error that isn't a conflict", async () => {
    let calls = 0;
    const failing = write(t.db, async () => {
      calls++;
      throw new Error("bad input");
    });
    await expect(failing).rejects.toThrow("bad input");
    expect(calls).toBe(1);
  });

  it("gives up after WRITE_ATTEMPTS conflicts in a row", async () => {
    let calls = 0;
    const conflict = Object.assign(new Error("could not serialize access"), { errno: "40001" });
    const failing = write(t.db, async () => {
      calls++;
      throw conflict;
    });
    await expect(failing).rejects.toBe(conflict);
    expect(calls).toBe(WRITE_ATTEMPTS);
  });
});

describe("isRetryable", () => {
  it("finds the SQLSTATE in Bun's errno, node-postgres's code, or a wrapped cause", () => {
    expect(isRetryable({ errno: "40001" })).toBe(true);
    expect(isRetryable({ code: "40P01" })).toBe(true);
    expect(isRetryable(new Error("query failed", { cause: { errno: "40001" } }))).toBe(true);
    expect(isRetryable({ code: "23505" })).toBe(false);
    expect(isRetryable("40001")).toBe(false);
  });
});
