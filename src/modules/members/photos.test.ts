import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { photoLimits } from "../../../packages/shared/src/lib/profile-photo";
import { type ApiTest, apiTest } from "../../../test/api";
import { testConfig } from "../../../test/config";
import { type FakeBucket, fakeBucket } from "../../../test/r2";
import { authUser } from "../../db/schema/auth";
import { accessLog, memberProfiles, roleAssignments, roles } from "../../db/schema/members";
import { cleanupUploads } from "../programs/assignment-jobs";
import { photoUrl, purgePhotos, remove, removeFor, set, uploadUrl } from "./photos";

// convex/photos.test.ts, against a stand-in R2 bucket (test/r2.ts). The cases through the member card come with the
// cards, the sweep of unclaimed uploads with #9's cleanup, and account deletion with #8. A file leaves the bucket by
// the `photos.purge` job; `purged()` runs the jobs sent so far, as the worker would.

const google = "https://lh3.googleusercontent.com/a/example=s96-c";
const owners = { APPRECIATION_ADMIN_EMAILS: "owner@example.com" };
let bucket: FakeBucket;
let t: ApiTest;
const tests: ApiTest[] = [];
let ran = 0;
const config = () => testConfig({ ...owners, ...bucket.env });

beforeAll(() => { bucket = fakeBucket(); });
beforeEach(async () => {
  bucket.objects.clear();
  bucket.failDeletes = false;
  ran = 0;
  t = await apiTest({ ...owners, ...bucket.env }, { queue: true });
  tests.push(t);
});
afterEach(() => Promise.all(tests.splice(0).map((each) => each.database.drop())));
afterAll(() => { bucket.stop(); });

async function account(email: string, name: string) {
  const id = email.split("@")[0]!, at = new Date();
  await t.run(async (tx) => {
    await tx.insert(authUser).values({ id, email, name, emailVerified: true, image: google, createdAt: at, updatedAt: at });
    await tx.insert(memberProfiles).values({
      ownerId: id, fullName: name, campus: "IPB University", studyProgram: "Ilmu Komputer", nextStep: 4, revision: 4, updatedAt: 1, memberType: "member", completedAt: 1,
    });
  });
  return Object.assign(t.withIdentity({ subject: id, email }), { id });
}
type Caller = Awaited<ReturnType<typeof account>>;

/** The owner, two admins holding members.manage (a key that changes other people's access), and a member. */
async function world() {
  const owner = await account("owner@example.com", "Pemilik");
  const admin = await account("admin@example.com", "Admin");
  const other = await account("other@example.com", "Admin Lain");
  const member = await account("member@example.com", "Rania Putri");
  await t.run(async (tx) => {
    await tx.insert(roles).values({ id: "admin", name: "Admin", description: "", permissions: ["members.manage"], updatedAt: 1, updatedBy: "test" });
    await tx.insert(roleAssignments).values([admin.id, other.id].map((ownerId) => ({ ownerId, roleId: "admin", assignedBy: "test", assignedAt: 1 })));
  });
  return { owner, admin, other, member };
}

/** The first bytes of a PNG of the given size, which is all the size check reads. */
function png(width: number, height: number, length = 64) {
  const bytes = new Uint8Array(length);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return bytes;
}

/** As the browser does: an upload address for the file, the PUT, then `set`. */
async function upload(caller: Caller, bytes: Uint8Array<ArrayBuffer> = png(800, 800), type = "image/png") {
  const { key, url } = await caller.mutation(uploadUrl, { type, size: bytes.length });
  expect((await fetch(url, { method: "PUT", headers: { "content-type": type }, body: bytes })).ok).toBe(true);
  return { key, result: await caller.action(set, { key }) };
}

/** Runs the `photos.purge` jobs sent since the last call, as the worker does, and returns the keys they named. */
async function purged() {
  const jobs = (await t.sent("photos.purge")).slice(ran);
  ran += jobs.length;
  for (const data of jobs) await purgePhotos({ db: t.database.db, config: config(), signal: new AbortController().signal }, data);
  return jobs.flatMap((data) => (Array.isArray(data.keys) ? data.keys : []));
}
const profileOf = (ownerId: string) => t.run(async (tx) => (await tx.select().from(memberProfiles).where(eq(memberProfiles.ownerId, ownerId)))[0]!);

describe("profile photos", () => {
  it("sweeps abandoned photo uploads and rechecks claims before deleting", async () => {
    const { member } = await world();
    const kept = await upload(member);
    const send = async () => {
      const body = png(800, 800);
      const { key, url } = await member.mutation(uploadUrl, { type: "image/png", size: body.length });
      expect((await fetch(url, { method: "PUT", headers: { "content-type": "image/png" }, body })).ok).toBe(true);
      return key;
    };
    const stray = await send();
    const late = await send();
    for (const data of await t.sent("assignments.cleanupUploads")) await t.mutation(cleanupUploads, { key: String(data.key) });
    expect((await t.sent("photos.purge")).length).toBe(2);
    expect(bucket.objects.has(kept.key)).toBe(true);
    await member.action(set, { key: late });
    await purged();
    expect(bucket.objects.has(stray)).toBe(false);
    expect(bucket.objects.has(late)).toBe(true);
    expect(bucket.objects.has(kept.key)).toBe(false);
  });

  it("puts an upload ahead of the Google photo, and replacing it deletes the old file", async () => {
    const { member } = await world();
    expect(await photoUrl(config(), await profileOf(member.id), google)).toBe(google);

    const first = await upload(member);
    expect(first).toEqual({ key: expect.stringMatching(new RegExp(`^photos/${member.id}/`)), result: {} });
    const profile = await profileOf(member.id);
    expect(profile.photoUploadedAt).toEqual(expect.any(Number));
    const url = await photoUrl(config(), profile, google);
    expect(url).toStartWith(`${bucket.env.R2_ENDPOINT}/test-photos/${first.key}?`);
    expect(new Uint8Array(await (await fetch(url!)).arrayBuffer())).toEqual(png(800, 800));
    // Signed from the start of the hour: the same address on every read within it, so the browser keeps it cached.
    expect(await photoUrl(config(), profile, google)).toBe(url);
    // Attaching the same upload twice, as a retried request does, changes nothing.
    expect(await member.action(set, { key: first.key })).toEqual({});

    const second = await upload(member, png(1200, 900));
    expect(second.result).toEqual({});
    expect(await purged()).toEqual([first.key]);
    expect(bucket.objects.has(first.key)).toBe(false);
    expect((await profileOf(member.id)).photoStorageId).toBe(second.key);
  });

  it("refuses small images, other formats and large files, deleting the upload", async () => {
    const { member } = await world();
    const kept = await upload(member);
    const cases: [Uint8Array<ArrayBuffer>, string, string][] = [
      [png(399, 800), "image/png", "Foto terlalu kecil (399 × 800 piksel)"],
      [new TextEncoder().encode("bukan gambar"), "image/png", "JPG, PNG, atau WebP"],
      // A stored type that does not match the bytes.
      [png(800, 800), "image/jpeg", "Jenis file tidak sesuai dengan isinya"],
    ];
    for (const [bytes, type, message] of cases) {
      const { key, result } = await upload(member, bytes, type);
      expect(result).toEqual({ error: expect.stringContaining(message) });
      expect(await purged()).toEqual([key]);
      expect(bucket.objects.has(key)).toBe(false);
    }
    // A format or a size the photo can't have gets no upload address at all.
    await expect(member.mutation(uploadUrl, { type: "image/svg+xml", size: 64 })).rejects.toMatchObject({ code: "VALIDATION", message: expect.stringContaining("JPG, PNG, atau WebP") });
    await expect(member.mutation(uploadUrl, { type: "image/png", size: photoLimits.maxBytes + 1 })).rejects.toThrow("maksimal 5 MB");
    // A file larger than the address allowed, had R2 taken it, is still refused when read back.
    const large = `photos/${member.id}/too-large`;
    bucket.objects.set(large, { body: png(800, 800, photoLimits.maxBytes + 1), type: "image/png" });
    expect(await member.action(set, { key: large })).toEqual({ error: expect.stringContaining("maksimal 5 MB") });
    expect(await purged()).toEqual([large]);
    // The photo they had stays.
    expect((await profileOf(member.id)).photoStorageId).toBe(kept.key);
  });

  it("turns away guests, deactivated members, and a file another member uses", async () => {
    const { admin, member } = await world();
    await expect(t.action(set, { key: `photos/${member.id}/x` })).rejects.toThrow("Masuk kembali");
    await expect(t.mutation(uploadUrl, { type: "image/png", size: 64 })).rejects.toThrow("Masuk kembali");
    await expect(t.mutation(remove, {})).rejects.toThrow("Masuk kembali");

    const { key: theirs } = await upload(admin);
    await expect(member.action(set, { key: theirs })).rejects.toThrow("Foto tidak ditemukan");
    expect((await profileOf(admin.id)).photoStorageId).toBe(theirs);
    await expect(member.action(set, { key: `photos/${member.id}/never-uploaded` })).rejects.toThrow("Foto tidak ditemukan");
    // Another member's upload not attached yet is no one's photo, but still not the caller's to take.
    const { key: pending, url } = await admin.mutation(uploadUrl, { type: "image/png", size: 64 });
    await fetch(url, { method: "PUT", headers: { "content-type": "image/png" }, body: png(800, 800) });
    await expect(member.action(set, { key: pending })).rejects.toThrow("Foto tidak ditemukan");
    expect(bucket.objects.has(pending)).toBe(true);

    const { key: waiting } = await member.mutation(uploadUrl, { type: "image/png", size: 64 });
    bucket.objects.set(waiting, { body: png(800, 800), type: "image/png" });
    await t.run((tx) => tx.update(memberProfiles).set({ deactivatedAt: 2 }).where(eq(memberProfiles.ownerId, member.id)));
    await expect(member.action(set, { key: waiting })).rejects.toThrow("dinonaktifkan");
    await expect(member.mutation(uploadUrl, { type: "image/png", size: 64 })).rejects.toThrow("dinonaktifkan");
    expect(bucket.objects.has(waiting)).toBe(true);
  });

  it("lets the member remove their photo, deleting the file and bringing the Google photo back", async () => {
    const { member } = await world();
    const { key } = await upload(member);
    await member.mutation(remove, {});
    expect(await purged()).toEqual([key]);
    expect(bucket.objects.has(key)).toBe(false);
    const profile = await profileOf(member.id);
    expect(profile).toMatchObject({ photoStorageId: null, photoUploadedAt: null });
    expect(await photoUrl(config(), profile, google)).toBe(google);
    // Removing again is a no-op.
    await member.mutation(remove, {});
    expect(await purged()).toEqual([]);
  });

  it("lets staff remove a member's photo under the member hierarchy, and logs it", async () => {
    const { owner, admin, other, member } = await world();
    const memberPhoto = await upload(member);
    const adminPhoto = await upload(admin);
    const ownerPhoto = await upload(owner);

    await expect(other.mutation(removeFor, { ownerId: admin.id })).rejects.toThrow("Hanya pemilik");
    await expect(admin.mutation(removeFor, { ownerId: owner.id })).rejects.toThrow("Foto pemilik");
    await expect(owner.mutation(removeFor, { ownerId: owner.id })).rejects.toThrow("halaman Profil");
    await expect(admin.mutation(removeFor, { ownerId: "missing" })).rejects.toThrow("Member tidak ditemukan");

    await admin.mutation(removeFor, { ownerId: member.id });
    expect((await profileOf(member.id)).photoStorageId).toBeNull();
    // Nothing to remove: no second log row.
    await admin.mutation(removeFor, { ownerId: member.id });
    await owner.mutation(removeFor, { ownerId: admin.id });
    expect(await purged()).toEqual([memberPhoto.key, adminPhoto.key]);
    expect(bucket.objects.has(ownerPhoto.key)).toBe(true);

    const log = await t.run((tx) => tx.select({ actorId: accessLog.actorId, targetId: accessLog.targetId, from: accessLog.from, to: accessLog.to })
      .from(accessLog).where(eq(accessLog.change, "photo")));
    expect(log).toHaveLength(2);
    expect(log).toEqual(expect.arrayContaining([
      { actorId: owner.id, targetId: admin.id, from: "uploaded", to: "removed" },
      { actorId: admin.id, targetId: member.id, from: "uploaded", to: "removed" },
    ]));
  });
});

describe("the photos.purge job", () => {
  it("deletes each key, takes one already gone, and throws on a failed delete so the worker tries again", async () => {
    bucket.objects.set("photos/a/1", { body: png(800, 800), type: "image/png" });
    const ctx = { db: t.database.db, config: config(), signal: new AbortController().signal };
    await purgePhotos(ctx, { keys: ["photos/a/1", "photos/a/gone"] });
    expect(bucket.objects.size).toBe(0);
    bucket.objects.set("photos/a/2", { body: png(800, 800), type: "image/png" });
    bucket.failDeletes = true;
    await expect(purgePhotos(ctx, { keys: ["photos/a/2"] })).rejects.toThrow("R2 answered 500");
    expect(bucket.objects.has("photos/a/2")).toBe(true);
  });
});

describe("without a photo bucket", () => {
  it("offers no uploads and shows the Google photo", async () => {
    const off = await apiTest(owners);
    tests.push(off);
    t = off;
    const member = await account("member@example.com", "Rania Putri");
    await expect(member.mutation(uploadUrl, { type: "image/png", size: 64 })).rejects.toMatchObject({ code: "UPLOADS_OFF" });
    expect(await photoUrl(testConfig(owners), { photoStorageId: "photos/member/old" }, google)).toBe(google);
  });
});
