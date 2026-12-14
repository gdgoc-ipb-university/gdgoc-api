import { afterEach, beforeEach, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { authUser } from "../src/db/schema/auth";
import { gogoFactVectors } from "../src/db/schema/gogo";
import { leagueSubmissions } from "../src/db/schema/league";
import { memberCards, memberProfiles, memberStats } from "../src/db/schema/members";
import { testDatabase, type TestDatabase } from "../test/db";
import { delta } from "./apply-delta";
import { convert } from "./convert";
import { component } from "./migration/archive";
import { doc, file, fixtures } from "./migration/fixture";

let fixture: Awaited<ReturnType<typeof fixtures>>, database: TestDatabase;
beforeEach(async () => { fixture = await fixtures(); database = await testDatabase(); });
afterEach(async () => { await database.drop(); await fixture.drop(); });

const user = doc("user", { name: "Fixture", email: "account@example.com", emailVerified: true, createdAt: 123, updatedAt: 456 });
const card = (id: string) => doc(id, { ownerId: "user", period: "2026/27", number: id, token: "token-" + id, issuedAt: 4 });
const profile = doc("profile", {
  ownerId: "user", fullName: "Fixture", campus: "Example", studyProgram: "Fixture", nextStep: 6,
  updatedAt: 1, revision: 1, instagram: "test", memberType: "member",
});
const vector = doc("vector", { factId: "memory", text: "Original", embedding: Array(1024).fill(0.1) });
const baseData = {
  [component + "user"]: [user], memberCards: [card("old")], memberProfiles: [profile], gogoFactVectors: [vector],
};
const edited = { ...profile, fullName: "Edited", completedAt: 4 };
const save = async () => {};
async function seed() {
  const base = await fixture.archive(baseData);
  await convert(database.db, base, { save, log: () => {} });
  return base;
}

it("keeps both Convex cutover streams out of conversion and delta writes", async () => {
  const heldAt = 1000 + 6_300_000;
  const held = doc("control", { protocol: 2, target: "staging", revision: "a".repeat(40), cycle: "b".repeat(64),
    armedAt: 1000, heldAt, storageUntil: 1000 });
  const base = await fixture.archive({ ...baseData, cutoverControl: [held], cutoverWork: [] });
  const next = await fixture.archive({ ...baseData, cutoverControl: [{ ...held, closedAt: heldAt, evidence: "c".repeat(64) }], cutoverWork: [] });
  await convert(database.db, base, { save, log: () => {} });
  expect((await delta(database.db, base, next, save)).pending.size).toBe(0);
});

it("previews, applies, replays and reverses changes with target-only writes intact", async () => {
  const { db } = database;
  const base = await seed();
  const next = await fixture.archive({
    ...baseData, [component + "user"]: [{ ...user, name: "Updated", updatedAt: 500 }],
    memberCards: [card("new")], memberProfiles: [{ ...edited, instagram: undefined }],
    gogoFactVectors: [{ ...vector, text: "Updated" }],
  });
  await db.insert(memberCards).values({ id: "target", ownerId: "other", number: "target", token: "target", period: "2026/27", issuedAt: 3 });
  const cards = async () => (await db.select().from(memberCards)).map(({ id }) => id).sort();
  const preview = await delta(db, base, next);
  expect(preview.conflicts).toEqual([]);
  expect(preview.pending.size).toBe(4);
  expect(await cards()).toEqual(["old", "target"]);
  expect((await delta(db, base, next, save)).conflicts).toEqual([]);
  expect(await cards()).toEqual(["new", "target"]);
  expect((await db.select().from(memberProfiles))[0]).toMatchObject({ instagram: null, completedAt: 4 });
  expect((await db.select().from(memberStats))[0].counts).toContainEqual({ key: "members", count: 1 });
  expect((await db.select().from(authUser))[0].updatedAt).toEqual(new Date(500));
  expect((await db.select().from(gogoFactVectors))[0].text).toBe("Updated");
  expect((await delta(db, base, next, save)).pending.size).toBe(0);
  expect((await delta(db, next, base, save)).conflicts).toEqual([]);
  expect(await cards()).toEqual(["old", "target"]);
  expect((await db.select().from(memberProfiles))[0]).toMatchObject({ instagram: "test", completedAt: null });
});

it("reconciles League submission arrays and skips the committed edit on replay", async () => {
  const work = doc("work", { teamId: "team", season: "test", revision: 1, links: [], files: [], updatedAt: 1, updatedBy: "user" });
  const changed = { ...work, revision: 2, files: [{ field: "demo", uploadId: "file" }] };
  const base = await fixture.archive({ ...baseData, leagueSubmissions: [work] });
  const next = await fixture.archive({ ...baseData, leagueSubmissions: [changed] });
  const { db } = database;
  await convert(db, base, { save, log: () => {} });
  expect((await delta(db, base, next, save)).conflicts).toEqual([]);
  expect((await db.select().from(leagueSubmissions))[0]?.files).toEqual(changed.files);
  expect((await delta(db, base, next)).pending.size).toBe(0);
});

it("stops instead of skipping an unmapped user table with a manifest suffix", async () => {
  const base = await fixture.archive({ ...baseData, audit_tables: [] });
  const next = await fixture.archive({ ...baseData, audit_tables: [doc("added")] });
  await convert(database.db, await fixture.archive(baseData), { save, log: () => {} });
  await expect(delta(database.db, base, next, save)).rejects.toThrow();
});

it("keeps the entire database intact on a conflict, even one arising during a file copy", async () => {
  const { db } = database;
  const base = await seed();
  const next = await fixture.archive({
    ...baseData, memberCards: [], memberProfiles: [{ ...edited, photoStorageId: "copy" }], _storage: [file("copy", "image")],
  }, { "_storage/copy.png": "image" });
  const update = async () => { await db.update(memberProfiles).set({ fullName: "Destination write" }).where(eq(memberProfiles.id, "profile")); };
  const expected = [{ table: "memberProfiles", id: "profile" }];
  expect((await delta(db, base, next, update)).conflicts).toEqual(expected);
  expect((await delta(db, base, next, async () => { throw new Error("Should not upload on conflict"); })).conflicts).toEqual(expected);
  expect(await db.select().from(memberCards)).toHaveLength(1);
  expect((await db.select().from(memberProfiles))[0].fullName).toBe("Destination write");
});

it("rejects lost storage metadata for unchanged references and unmapped writes on derived stats", async () => {
  const stats = doc("stats", { counts: [], rebuiltAt: 10 });
  const rows = { ...baseData, memberStats: [stats], memberProfiles: [{ ...profile, photoStorageId: "photo" }] };
  const blobs = { "_storage/photo.png": "image" };
  const data = { ...rows, _storage: [file("photo", "image")] };
  const base = await fixture.archive(data, blobs);
  await convert(database.db, base, { save, log: () => {} });
  const missing = await fixture.archive({ ...rows, memberCards: [] });
  await expect(delta(database.db, base, missing, save)).rejects.toThrow("Missing _storage metadata");
  const unknown = await fixture.archive({ ...data, memberCards: [], memberStats: [{ ...stats, newField: 1 }] }, blobs);
  await expect(delta(database.db, base, unknown, save)).rejects.toThrow("Unmapped field");
  expect((await database.db.select().from(memberCards)).map(({ id }) => id)).toEqual(["old"]);
});

it("rolls back earlier writes if a later constraint fails", async () => {
  const { db } = database;
  const base = await seed();
  const source = await fixture.archive({
    ...baseData, [component + "user"]: [{ ...user, name: "Updated" }], gogoFactVectors: [{ ...vector, embedding: [1] }],
  });
  await expect(delta(db, base, source, save)).rejects.toThrow();
  expect((await db.select().from(authUser))[0].name).toBe("Fixture");
});

it("refuses insert-only deltas against an unseeded database", async () => {
  const base = await fixture.archive({ [component + "user"]: [] });
  const next = await fixture.archive({ [component + "user"]: [user] });
  await expect(delta(database.db, base, next, save)).rejects.toThrow("Missing initial import");
  expect(await database.db.select().from(authUser)).toEqual([]);
});
