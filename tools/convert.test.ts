import { afterAll, beforeAll, expect, it } from "bun:test";
import { authAccount, authRateLimit, authSession, authUser, authVerification } from "../src/db/schema/auth";
import { gogoFactVectors } from "../src/db/schema/gogo";
import { leagueSubmissions, leagueTeams } from "../src/db/schema/league";
import { memberProfiles, memberStats } from "../src/db/schema/members";
import { submissionFiles } from "../src/db/schema/programs";
import { testDatabase, type TestDatabase } from "../test/db";
import { convert } from "./convert";
import { component } from "./migration/archive";
import { doc, file, fixtures } from "./migration/fixture";
import { convertRow, tables } from "./migration/mapping";
import { uploader } from "./migration/storage";

let fixture: Awaited<ReturnType<typeof fixtures>>;
beforeAll(async () => { fixture = await fixtures(); });
afterAll(async () => { await fixture.drop(); });

const dates = { createdAt: 1_700_000_000_000, updatedAt: 1_700_000_010_000 };
const user = doc("owner", { name: "Synthetic", email: "test@example.com", emailVerified: true, ...dates });
const profile = doc("profile", {
  ownerId: "owner", fullName: "Synthetic", campus: "Example", studyProgram: "Test", nextStep: 6,
  revision: 1, updatedAt: 123, completedAt: 120, memberType: "member", photoStorageId: "photo",
});
const files = { "_storage/photo.png": "photo bytes", "_storage/work": "work bytes" };
const data = {
  [component + "user"]: [user],
  [component + "session"]: [doc("session", { userId: "owner", token: "test-only", expiresAt: dates.updatedAt, ...dates })],
  [component + "account"]: [doc("account", { userId: "owner", accountId: "external", providerId: "google", ...dates })],
  [component + "verification"]: [doc("verify", { identifier: "test", value: "private", expiresAt: dates.updatedAt, ...dates })],
  [component + "rateLimit"]: [doc("rate", { count: 1, key: "test", lastRequest: dates.updatedAt })],
  [component + "jwks"]: [doc("unused", { privateKey: "private" })],
  memberProfiles: [profile],
  submissionFiles: [doc("attachment", {
    ownerId: "owner", assignmentId: "assignment", storageId: "work", createdAt: 1, name: "file", contentType: "image/png", size: 10,
  })],
  gogoFactVectors: [doc("vector", { factId: "fact", text: "test", embedding: Array(1024).fill(0.5) })],
  _storage: [file("photo", "photo bytes"), file("work", "work bytes")],
};

it("maps all 62 app tables and five Better Auth models, excluding worker state and signing keys", () => {
  expect(tables.size).toBe(67);
  expect(tables.has("workerSwitches")).toBe(false);
  expect(tables.has(component + "jwks")).toBe(false);
  expect(() => convertRow("memberProfiles", { ...profile, id: "different" })).toThrow("Unmapped");
  expect(() => convertRow("memberProfiles", { ...profile, nextStep: "6" })).toThrow("Wrong type");
  expect(() => convertRow("memberProfiles", { ...profile, ownerId: "../" })).toThrow("Invalid file");
  expect(() => convertRow(component + "user", { ...user, createdAt: "yesterday" })).toThrow("timestamp");
  expect(() => convertRow(component + "user", { ...user, username: false })).toThrow("Unmapped");
  expect(() => convertRow("gogoFactVectors", { ...data.gogoFactVectors[0], embedding: ["1"] })).toThrow("Wrong type");
  expect(() => convertRow("discordLinks", doc("link", { roles: [1] }))).toThrow("Wrong type");
});

async function isolated(test: (db: TestDatabase["db"]) => Promise<void>) {
  const database = await testDatabase();
  try { await test(database.db); } finally { await database.drop(); }
}

it("rolls back a dry run, then preserves IDs, dates, vectors and object keys, rebuilding counts once", async () => {
  await isolated(async (db) => {
    const snapshot = await fixture.archive(data, files);
    const lines: string[] = [], copied: string[] = [];
    const log = (line: string) => lines.push(line);
    const result = { rows: 8, files: 2, members: 1 };
    expect(await convert(db, snapshot, { log })).toEqual(result);
    expect(await db.select().from(authUser)).toEqual([]);
    expect(await db.select().from(memberStats)).toEqual([]);
    const save = uploader({ MEMBER_PHOTOS_BUCKET: "photos-bucket", ASSIGNMENT_SUBMISSIONS_BUCKET: "work-bucket",
      R2_ENDPOINT: "http://localhost", R2_ACCESS_KEY_ID: "fake", R2_SECRET_ACCESS_KEY: "fake" }, async (req) => {
      expect(req.method).toBe("PUT");
      expect(req.headers.get("if-none-match")).toBe("*");
      expect(req.headers.get("content-type")).toBe("image/png");
      copied.push(new URL(req.url).pathname + " " + await req.text());
      return new Response(null, { status: 200 });
    });
    expect(await convert(db, snapshot, { save, log })).toEqual(result);
    expect(copied).toEqual(["/photos-bucket/photos/owner/photo photo bytes", "/work-bucket/submissions/owner/work work bytes"]);
    expect((await db.select().from(memberProfiles))[0]).toMatchObject({ id: "profile", creationTime: 1.25, photoStorageId: "photos/owner/photo" });
    expect((await db.select().from(submissionFiles))[0].storageId).toBe("submissions/owner/work");
    expect((await db.select().from(authUser))[0]).toMatchObject({ id: "owner", createdAt: new Date(dates.createdAt) });
    expect((await db.select().from(authSession))[0]).toMatchObject({ id: "session", userId: "owner", expiresAt: new Date(dates.updatedAt) });
    expect((await db.select().from(authAccount))[0].userId).toBe("owner");
    expect((await db.select().from(authVerification))[0].value).toBe("private");
    expect((await db.select().from(authRateLimit))[0].lastRequest).toBe(dates.updatedAt);
    expect((await db.select().from(gogoFactVectors))[0].embedding).toHaveLength(1024);
    expect((await db.select().from(memberStats))[0].counts).toContainEqual({ key: "members", count: 1 });
    await expect(convert(db, snapshot, { save, log })).rejects.toThrow("empty");
    expect(copied).toHaveLength(2);
    expect(lines.join(" ")).not.toMatch(/private|Synthetic|test@example/);
  });
});

it("imports League registration objects and submission arrays without accepting encoded JSON strings", async () => {
  const registration = { paid: true, importedAt: 2, importedBy: "owner" };
  const links = [{ field: "demo", url: "https://example.org" }], files = [{ field: "file", uploadId: "upload" }];
  const team = doc("team", {
    season: "test", name: "Test", track: "software", code: "test", inviteToken: "fixture", createdBy: "owner",
    createdAt: 1, updatedAt: 2, registration,
  });
  const work = doc("work", {
    teamId: "team", season: "test", revision: 1, links, files, updatedAt: 3, updatedBy: "owner",
  });
  expect(() => convertRow("leagueTeams", { ...team, registration: "{}" })).toThrow("Wrong type");
  await isolated(async (db) => {
    const snapshot = await fixture.archive({ [component + "user"]: [user], leagueTeams: [team], leagueSubmissions: [work] });
    await convert(db, snapshot, { save: async () => {}, log: () => {} });
    expect((await db.select().from(leagueTeams))[0]?.registration).toEqual(registration);
    expect((await db.select().from(leagueSubmissions))[0]).toMatchObject({ links, files });
  });
});

it("rejects an unknown nonempty table and rolls back earlier batches", async () => {
  await isolated(async (db) => {
    const snapshot = await fixture.archive({ [component + "user"]: [user], newFeature: [doc("new")] });
    await expect(convert(db, snapshot, { save: async () => {}, log: () => {} })).rejects.toThrow("newFeature");
    const suffixed = await fixture.archive({ [component + "user"]: [user], audit_tables: [doc("new")] });
    await expect(convert(db, suffixed, { save: async () => {}, log: () => {} })).rejects.toThrow();
    expect(await db.select().from(authUser)).toEqual([]);
  });
});

it("stops on unrecognized document streams and ambiguous or private counters before rebuilding stats", async () => {
  await expect(fixture.archive(data, { ...files, "hidden/rows.jsonl": "{}" })).rejects.toThrow("Unexpected JSONL");
  const stats = doc("counts", { counts: [{ key: "members", count: 1 }], rebuiltAt: 2 });
  expect(() => convertRow("memberStats", { ...stats, counts: [{ key: "private", count: 1 }] })).toThrow("Invalid member counter");
  await isolated(async (db) => {
    const snapshot = await fixture.archive({ ...data, memberStats: [stats, { ...stats, _id: "duplicate" }] }, files);
    await expect(convert(db, snapshot, { log: () => {} })).rejects.toThrow("Multiple member stats");
    expect(await db.select().from(authUser)).toEqual([]);
  });
});

it("verifies existing storage on a retry and refuses a conflicting object", async () => {
  const upload = uploader({ MEMBER_PHOTOS_BUCKET: "photos", R2_ENDPOINT: "http://localhost", R2_ACCESS_KEY_ID: "fake", R2_SECRET_ACCESS_KEY: "fake" },
    async (req) => req.method === "PUT" ? new Response(null, { status: 412 }) : new Response("expected", { headers: { "content-type": "image/png" } }));
  const ref = { bucket: "MEMBER_PHOTOS_BUCKET" as const, id: "photo", key: "photos/owner/photo" };
  await upload(ref, new TextEncoder().encode("expected").buffer, "image/png");
  await expect(upload(ref, new TextEncoder().encode("different").buffer, "image/png")).rejects.toThrow("differs");
});

it("keeps fractional creation times across batches and preserves a card counter", async () => {
  await isolated(async (db) => {
    const snapshot = await fixture.archive({
      [component + "user"]: [user],
      cardCounters: [doc("year", { period: "2026/27", issued: 251 })],
      memberCards: Array.from({ length: 251 }, (_, i) => doc("card" + i, {
        ownerId: "u" + i, period: "2026/27", number: "n" + i, token: "fixture" + i, issuedAt: 100 + i,
      })),
    });
    const result = await convert(db, snapshot, { save: async () => {}, log: () => {} });
    expect(result.rows).toBe(253);
    const [row] = await db.$client`select (select count(*)::int from member_cards where creation_time=1.25) as cards, issued from card_counters`;
    expect(row).toEqual({ cards: 251, issued: 251 });
  });
});
