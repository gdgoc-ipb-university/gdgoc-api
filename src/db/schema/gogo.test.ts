import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { cosineDistance, sql } from "drizzle-orm";
import { type TestDatabase, testDatabase } from "../../../test/db";
import { GOGO_EMBEDDING_DIMENSIONS, gogoFactVectors } from "./gogo";

let t: TestDatabase;
beforeAll(async () => {
  t = await testDatabase();
});
afterAll(() => t.drop());

/** A unit vector pointing mostly along one axis. */
function along(axis: number, lean = 0) {
  const vector = new Array<number>(GOGO_EMBEDDING_DIMENSIONS).fill(0);
  vector[axis] = 1;
  vector[(axis + 1) % GOGO_EMBEDDING_DIMENSIONS] = lean;
  return vector;
}

describe("Gogo's fact vectors", () => {
  it("finds the nearest fact by cosine distance, as Convex's vector search did", async () => {
    await t.db.insert(gogoFactVectors).values([
      { factId: "jadwal", text: "Jadwal Study Jam", embedding: along(0) },
      { factId: "biaya", text: "Biaya Tech League", embedding: along(5) },
      { factId: "jadwal-lain", text: "Jadwal lain", embedding: along(0, 0.5) },
    ]);
    const distance = cosineDistance(gogoFactVectors.embedding, along(0, 0.1));
    const nearest = await t.db.select({ factId: gogoFactVectors.factId }).from(gogoFactVectors).orderBy(distance).limit(2);
    expect(nearest.map((row) => row.factId)).toEqual(["jadwal", "jadwal-lain"]);
  });

  it("refuses an embedding of another length", async () => {
    const short = `[${new Array(8).fill(0.1).join(",")}]`;
    const bad = sql`insert into gogo_fact_vectors (id, creation_time, fact_id, text, embedding) values ('x', 0, 'f', 't', ${short}::vector)`;
    // execute() is lazy: Promise.resolve runs it.
    await expect(Promise.resolve(t.db.execute(bad))).rejects.toThrow();
  });
});
