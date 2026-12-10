import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { type TestDatabase, testDatabase } from "../../../test/db";
import { memberProfiles } from "./members";

let t: TestDatabase;
beforeAll(async () => {
  t = await testDatabase();
});
afterAll(() => t.drop());

const profile = {
  ownerId: "user-1", fullName: "Gogo Pixel", campus: "IPB University", studyProgram: "Ilmu Komputer",
  nextStep: 6 as const, revision: 1, updatedAt: 1_765_000_000_000,
};

describe("the schema keeps Convex's rules", () => {
  it("gives a new row an id of Convex's shape and its creation time", async () => {
    const before = Date.now();
    const [row] = await t.db.insert(memberProfiles).values(profile).returning();
    expect(row!.id).toMatch(/^[0-9a-hjkmnp-tv-z]{32}$/);
    expect(row!.creationTime).toBeGreaterThanOrEqual(before);
  });

  it("keeps a converted row's Convex id", async () => {
    await t.db.insert(memberProfiles).values({ ...profile, id: "jd7c2k8m4x1q9w3e5r6t0y2u4i8o1p3a", ownerId: "user-2" });
    const [row] = await t.db.select().from(memberProfiles).where(eq(memberProfiles.ownerId, "user-2"));
    expect(row!.id).toBe("jd7c2k8m4x1q9w3e5r6t0y2u4i8o1p3a");
  });

  it("refuses a value outside a union of literals, as Convex's validator did", async () => {
    const bad = sql`insert into member_profiles (id, creation_time, owner_id, full_name, campus, study_program, next_step,
      revision, updated_at, member_type) values ('x', 0, 'user-3', 'A', 'B', 'C', 6, 1, 0, 'admin')`;
    // execute() is lazy: Promise.resolve runs it.
    await expect(Promise.resolve(t.db.execute(bad))).rejects.toMatchObject({ cause: { constraint: "member_profiles_member_type_values" } });
    const badStep = sql`insert into member_profiles (id, creation_time, owner_id, full_name, campus, study_program, next_step,
      revision, updated_at) values ('y', 0, 'user-4', 'A', 'B', 'C', 7, 1, 0)`;
    await expect(Promise.resolve(t.db.execute(badStep))).rejects.toMatchObject({ cause: { constraint: "member_profiles_next_step_values" } });
  });

  it("finds a member by a word of their name through the search index's expression", async () => {
    const rows = await t.db.select({ ownerId: memberProfiles.ownerId }).from(memberProfiles)
      .where(sql`to_tsvector('simple', ${memberProfiles.fullName}) @@ to_tsquery('simple', 'pixel:*')`);
    expect(rows.map((row) => row.ownerId).sort()).toEqual(["user-1", "user-2"]);
  });
});
