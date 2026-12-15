import { expect, it } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "../src/db/client";
import { nativeTable } from "../src/db/native-id";
import { authSession, authUser, cardCounters, flagTaskStats, gogoFactVectors, memberProfiles, submissionFiles } from "../src/db/schema";
import { testDatabase } from "../test/db";
import { convert } from "./convert";
import { component, Snapshot } from "./migration/archive";
import { download } from "./migration/reverse-download";
import { archive, id, keysTable, owner, photo, profile, run, stamp, user, userTable } from "./migration/reverse-fixture";

async function isolated(test: (db: Db, root: string, base: string, out: string) => Promise<void>) {
  const database = await testDatabase();
  const root = await mkdtemp(join(tmpdir(), "reverse-test-"));
  try {
    const base = await archive(root, "base");
    await convert(database.db, await Snapshot.open(base), {
      save: async (ref, bytes) => { await Bun.write(join(root, ref.key), bytes); },
      log: (line) => { if (line.includes("private-name")) throw new Error("Sensitive log"); },
    });
    await test(database.db, root, base, join(root, "out.zip"));
  } finally {
    await database.drop();
    await rm(root, { recursive: true, force: true });
  }
}

const heldAt = stamp + 6_300_000, storageUntil = heldAt + 1000;
const marker = { _id: id("cutoverControl"), _creationTime: stamp + 0.75, protocol: 2, target: "staging", revision: "a".repeat(40),
  cycle: "b".repeat(64), armedAt: stamp, heldAt, storageUntil, closedAt: storageUntil, evidence: "c".repeat(64) };

it("binds native T0 and frozen manifest checks to the cycle and every journal stamp", async () => {
  const root = await mkdtemp(join(tmpdir(), "manifest-test-"));
  try {
    const manifest = (zip: string, ...args: string[]) => Bun.spawnSync(["bun", "tools/migration/reverse-manifest.ts", zip, ...args],
      { env: { PATH: process.env.PATH }, stderr: "ignore" });
    const binding = [marker.target, marker.revision, marker.cycle];
    const stamps = [marker.armedAt, heldAt, storageUntil, marker.closedAt].map(String);
    const frozen = [...binding, ...stamps, marker.evidence];
    const empty = await archive(root, "empty");
    const complete = await archive(root, "complete", { cutoverControl: [marker] });
    const partial = await archive(root, "partial", { cutoverControl: [{ ...marker, evidence: undefined }] });
    const prior = { ...marker, cycle: "d".repeat(64), evidence: undefined, closedAt: undefined };
    const armed = await archive(root, "armed", { cutoverControl: [{ ...prior, heldAt: undefined, storageUntil: stamp + 1 }] });
    const held = await archive(root, "held", { cutoverControl: [prior] });
    const closed = await archive(root, "closed", { cutoverControl: [{ ...prior, closedAt: storageUntil }] });
    const busy = await archive(root, "busy", { cutoverWork: [{ _id: id("cutoverWork"), _creationTime: stamp }] });
    const ordinary = manifest(empty);
    expect(ordinary.success).toBe(true);
    for (const result of [manifest(empty, ...binding), manifest(armed, ...binding), manifest(held, ...binding),
      manifest(closed, ...binding), manifest(complete, ...frozen)]) {
      expect(result.success).toBe(true);
      expect(result.stdout.toString()).toBe(ordinary.stdout.toString());
    }
    for (const result of [manifest(complete, ...binding), manifest(partial, ...binding), manifest(busy, ...binding),
      manifest(empty, ...frozen), manifest(partial, ...frozen), manifest(complete, ...binding, ...stamps),
      manifest(complete, marker.target, marker.revision, "d".repeat(64), ...stamps, marker.evidence),
      manifest(complete, ...binding, ...stamps, "d".repeat(64))]) {
      expect(result.success).toBe(false);
    }
    for (const [index, value] of stamps.entries()) {
      const changed = [...stamps];
      changed[index] = String(Number(value) + (index % 2 ? 1 : -1));
      expect(manifest(complete, ...binding, ...changed, marker.evidence).success).toBe(false);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it("merges real PG inserts, updates and deletes with target-only writes and replays cleanly", async () => {
  await isolated(async (db, root, base, out) => {
    const other = { _id: id("cardCounters", 2), _creationTime: stamp, period: "extra", issued: 8 };
    const target = await archive(root, "target", {
      cutoverControl: [marker],
      cardCounters: [{ _id: id("cardCounters"), _creationTime: stamp, period: "test", issued: 2 }, other],
      [keysTable]: [{ _id: id(keysTable), _creationTime: stamp, publicKey: "changed", privateKey: "fixture-key", createdAt: stamp }],
    });
    await db.delete(cardCounters);
    await db.update(authUser).set({ updatedAt: new Date(stamp + 9) });
    await db.insert(authSession).values({ id: id(component + "session"), userId: owner, token: "fixture-key",
      createdAt: new Date(stamp), updatedAt: new Date(stamp), expiresAt: new Date(stamp + 1000) });
    await db.update(memberProfiles).set({ fullName: "changed", completedAt: null });
    await db.insert(flagTaskStats).values({ id: id("flagTaskStats"), assignmentId: id("assignments"), solves: 0, firstBlood: null });
    await db.insert(gogoFactVectors).values({ id: id("gogoFactVectors"), factId: id("gogoFacts"), text: "test", embedding: Array(1024).fill(0.1) });
    expect(await run(db, base, target, out)).toBe(0);
    expect((await stat(out)).mode & 0o777).toBe(0o600);
    const merged = await Snapshot.open(out);
    const first = async (name: string) => [...(await merged.rows(name)).values()][0];
    expect([...(await merged.rows("cardCounters")).values()]).toEqual([other]);
    expect(await first(userTable)).toEqual({ ...user, updatedAt: stamp + 9 });
    expect(await first(keysTable)).toMatchObject({ publicKey: "changed" });
    expect(await first("cutoverControl")).toEqual(marker);
    const stream = Bun.spawnSync(["unzip", "-p", out, "cutoverControl/documents.jsonl"]);
    expect(stream.stdout.toString()).toBe(JSON.stringify(marker));
    const work = Bun.spawnSync(["unzip", "-p", out, "cutoverWork/documents.jsonl"]);
    expect(work.success).toBe(true);
    expect(work.stdout.byteLength).toBe(0);
    expect(await first(component + "session")).toMatchObject({ _creationTime: stamp, userId: owner, expiresAt: stamp + 1000 });
    expect(await first("memberProfiles")).toMatchObject({ _creationTime: profile._creationTime, fullName: "changed", photoStorageId: photo });
    expect(await first("memberProfiles")).not.toHaveProperty("completedAt");
    expect(await first("memberStats")).toMatchObject({ counts: [] });
    expect(await first("flagTaskStats")).toHaveProperty("firstBlood", null);
    expect((await first("gogoFactVectors")).embedding).toEqual(Array(1024).fill(Math.fround(0.1)));
    const retry = join(root, "retry.zip");
    expect(await run(db, base, out, retry)).toBe(0);
    expect(await (await Snapshot.open(retry)).rows("memberStats")).toEqual(await merged.rows("memberStats"));
    expect(await run(db, base, target, out)).toBe(1);
    expect(await (await Snapshot.open(out)).rows("cardCounters")).toEqual(new Map([[other._id, other]]));
  });
}, 30000);

it("publishes nothing on divergence, malformed IDs, broken storage or wrong-table references", async () => {
  await isolated(async (db, root, base, out) => {
    await db.update(memberProfiles).set({ fullName: "PG" });
    const conflict = await archive(root, "conflict", { memberProfiles: [{ ...profile, campus: "Convex" }] });
    expect(await run(db, base, conflict, out)).toBe(2);
    const broken = await archive(root, "broken", {}, "wrong");
    expect(await run(db, base, broken, out)).toBe(1);
    await db.insert(flagTaskStats).values({ id: id("flagTaskStats"), assignmentId: id("roles"), solves: 0 });
    expect(await run(db, base, base, out)).toBe(1);
    await db.delete(flagTaskStats);
    await db.update(memberProfiles).set({ id: "1".repeat(32) });
    expect(await run(db, base, base, out)).toBe(1);
    expect(await Bun.file(out).exists()).toBe(false);
  });
}, 30000);

it("uses verified offline photo and submission objects, keeping the old unreferenced blob", async () => {
  await isolated(async (db, root, base, out) => {
    const key = `photos/${owner}/${crypto.randomUUID()}`;
    const attachment = `submissions/${owner}/${stamp}-${crypto.randomUUID()}`;
    await db.update(memberProfiles).set({ photoStorageId: key, photoUploadedAt: stamp });
    await db.insert(submissionFiles).values({ id: id("submissionFiles"), assignmentId: id("assignments"), ownerId: owner,
      storageId: attachment, name: "file", createdAt: stamp, size: 4, contentType: "application/pdf" });
    let redirect = true;
    const seen: string[] = [];
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      const url = new URL(request.url);
      if (redirect) return Response.redirect(url.origin + "/elsewhere");
      if (!url.searchParams.has("X-Amz-Signature") || request.method !== "GET") return new Response(null, { status: 403 });
      seen.push(url.pathname);
      const photo = url.pathname === `/photos-bucket/${key}`;
      return new Response(photo ? "face" : "work", { headers: { "Content-Type": photo ? "image/png" : "application/pdf" } });
    } });
    const env = { ROLLBACK_FILES: root, R2_ENDPOINT: server.url.origin, R2_ACCESS_KEY_ID: "test", R2_SECRET_ACCESS_KEY: "test",
      MEMBER_PHOTOS_BUCKET: "photos-bucket", ASSIGNMENT_SUBMISSIONS_BUCKET: "work-bucket" };
    try {
      await expect(download(db, env)).rejects.toThrow();
      redirect = false;
      expect(await download(db, env)).toBe(2);
      expect(seen).toEqual([`/photos-bucket/${key}`, `/work-bucket/${attachment}`]);
      expect(await download(db, env)).toBe(2);
      await Bun.write(join(root, key), "fake");
      await expect(download(db, env)).rejects.toThrow("Mirror mismatch");
    } finally { server.stop(true); }
    expect(await run(db, base, base, out)).toBe(1);
    expect(await run(db, base, base, out, root)).toBe(1);
    await Bun.write(join(root, key), "face");
    expect(await run(db, base, base, out, root)).toBe(0);
    const merged = await Snapshot.open(out), storage = await merged.rows("_storage");
    const read = async (id: string) => new TextDecoder().decode(await merged.blob(storage.get(id)!));
    expect(await read(photo)).toBe("photo");
    const ref = (await merged.rows("memberProfiles")).get(profile._id)!.photoStorageId as string;
    expect(nativeTable(ref)).toBe(540);
    expect(await read(ref)).toBe("face");
    expect(await read((await merged.rows("submissionFiles")).get(id("submissionFiles"))!.storageId as string)).toBe("work");
    expect(await run(db, base, out, join(root, "retry.zip"), root)).toBe(0);
  });
}, 30000);
