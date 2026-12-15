import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { t as types } from "elysia";
import { eq } from "drizzle-orm";
import { type ApiTest, apiTest } from "../test/api";
import { memberOprec } from "./db/schema";
import { unique } from "./db/unique";
import { ArgumentError, mutation, query } from "./functions";

// The definitions every module is written in, exercised through the test helper the way a ported test uses them.

const setOprec = mutation({
  args: types.Object({ open: types.Boolean(), message: types.Optional(types.String()) }),
  handler: async (ctx, { open, message }) => {
    if (!ctx.identity) throw new Error("Masuk dulu");
    await ctx.db.delete(memberOprec);
    await ctx.db.insert(memberOprec).values({ open, message, updatedBy: ctx.identity.subject, updatedAt: 0 });
    if (message === "fail after writing") throw new Error("failed on purpose");
    return open;
  },
});

const readOprec = query({
  args: types.Object({}),
  handler: async (ctx) => unique(await ctx.db.select().from(memberOprec).limit(2), "oprec row"),
});

const writeInQuery = query({
  args: types.Object({}),
  handler: async (ctx) => ctx.db.insert(memberOprec).values({ open: true, updatedBy: "x", updatedAt: 0 }),
});

let t: ApiTest;
beforeAll(async () => {
  t = await apiTest();
});
afterAll(() => t.database.drop());

describe("functions through the test helper", () => {
  it("passes the caller's identity, and none when signed out", async () => {
    await expect(t.mutation(setOprec, { open: true })).rejects.toThrow("Masuk dulu");
    expect(await t.withIdentity({ subject: "owner-1" }).mutation(setOprec, { open: true })).toBe(true);
    expect(await t.query(readOprec, {})).toMatchObject({ open: true, updatedBy: "owner-1" });
  });

  it("refuses arguments that don't match the validator, as Convex did", async () => {
    const owner = t.withIdentity({ subject: "owner-1" });
    // A client can send anything; the cast stands for that.
    const wrong = { open: "yes" } as never;
    await expect(owner.mutation(setOprec, wrong)).rejects.toBeInstanceOf(ArgumentError);
    await expect(owner.mutation(setOprec, wrong)).rejects.toThrow("/open");
  });

  it("rolls a mutation back whole when it throws, as a Convex mutation was", async () => {
    await expect(t.withIdentity({ subject: "owner-2" }).mutation(setOprec, { open: false, message: "fail after writing" }))
      .rejects.toThrow("failed on purpose");
    expect(await t.query(readOprec, {})).toMatchObject({ open: true, updatedBy: "owner-1" });
  });

  it("refuses a write inside a query", async () => {
    await expect(t.query(writeInQuery, {})).rejects.toMatchObject({ cause: { message: expect.stringContaining("read-only") } });
  });

  it("seeds and reads with run, like convex-test", async () => {
    await t.run((tx) => tx.update(memberOprec).set({ message: "Dibuka lagi" }));
    const rows = await t.run((tx) => tx.select().from(memberOprec).where(eq(memberOprec.open, true)));
    expect(rows.map((row) => row.message)).toEqual(["Dibuka lagi"]);
  });
});

describe("unique", () => {
  it("gives the row, null for none, and refuses more than one", () => {
    expect(unique([{ a: 1 }], "row")).toEqual({ a: 1 });
    expect(unique([], "row")).toBeNull();
    expect(() => unique([{ a: 1 }, { a: 2 }], "member profile")).toThrow("Expected at most one member profile");
  });
});
