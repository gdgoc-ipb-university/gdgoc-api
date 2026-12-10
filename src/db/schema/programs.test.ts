import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { asc, sql } from "drizzle-orm";
import { type TestDatabase, testDatabase } from "../../../test/db";
import { assignments } from "./programs";

let t: TestDatabase;
beforeAll(async () => {
  t = await testDatabase();
});
afterAll(() => t.drop());

const task = { title: "Tugas", description: "", status: "published" as const, revision: 1, createdBy: "staff", createdAt: 0, updatedAt: 0 };

describe("assignments", () => {
  it("refuses an audience tag Convex's validator refused", async () => {
    await t.db.insert(assignments).values({ ...task, audience: ["member", "core"] });
    const bad = sql`insert into assignments (id, creation_time, title, description, status, revision, created_by,
      created_at, updated_at, audience) values ('x', 0, 'T', '', 'published', 1, 's', 0, 0, array['member', 'admin'])`;
    // execute() is lazy: Promise.resolve runs it.
    await expect(Promise.resolve(t.db.execute(bad))).rejects.toMatchObject({ cause: { constraint: "assignments_audience_values" } });
  });

  it("lists tasks without a deadline before the dated ones, as by_status_due did in Convex", async () => {
    await t.db.insert(assignments).values([{ ...task, title: "dated", dueAt: 5 }, { ...task, title: "open" }]);
    const rows = await t.db.select({ title: assignments.title }).from(assignments)
      .where(sql`${assignments.title} in ('dated', 'open')`)
      .orderBy(asc(assignments.status), sql`${assignments.dueAt} asc nulls first`);
    expect(rows.map((row) => row.title)).toEqual(["open", "dated"]);
  });
});
