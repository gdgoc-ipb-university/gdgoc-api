import { afterAll, beforeAll, expect, it } from "bun:test";
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PgBoss } from "pg-boss";
import type { BucketConfig } from "../../../packages/shared/src/lib/s3-sign";
import { testConfig } from "../../../test/config";
import { testDatabase, type TestDatabase } from "../../../test/db";
import { fakeBucket } from "../../../test/r2";
import { memberProfiles } from "../../db/schema/members";
import { submissionFiles } from "../../db/schema/programs";
import { jobs } from "../../jobs/queues";
import { crons } from "../../jobs/schedule";
import { createBoss, startWorker, type RunEvent } from "../../jobs/worker";

// CI uses the signed HTTP fixture. For a second check against rclone serve s3, point both variables at its
// disposable local directory and loopback endpoint (test-key,test-secret; --dir-cache-time 0). Seeding the
// backing files lets us set real object ages without changing the signing clock or pg-boss's scheduling clock.
type Store = { config: BucketConfig; put(key: string, at: number): void; has(key: string): boolean; close(): void };

function store(): Store {
  const root = process.env.UPLOAD_WORKER_TEST_S3_ROOT, endpoint = process.env.UPLOAD_WORKER_TEST_S3_ENDPOINT;
  if ((root || endpoint) && (!root || !endpoint || !/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint))) {
    throw new Error("The disposable S3 fixture needs a local root and an explicit HTTP loopback port");
  }
  const bucket = `worker-${crypto.randomUUID()}`, dir = root && join(root, bucket);
  const fake = dir ? null : fakeBucket(bucket);
  if (dir) mkdirSync(dir);
  const config = testConfig(fake?.env ?? {
    MEMBER_PHOTOS_BUCKET: bucket, R2_ENDPOINT: endpoint!, R2_ACCESS_KEY_ID: "test-key", R2_SECRET_ACCESS_KEY: "test-secret",
  }).photoBucket!;
  const body = Uint8Array.of(42);
  return {
    config,
    put(key: string, at: number) {
      if (fake) fake.objects.set(key, { body, type: "application/octet-stream", modifiedAt: at });
      else {
        const file = join(dir!, key);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, body);
        utimesSync(file, new Date(at), new Date(at));
      }
    },
    has: (key: string) => fake ? fake.objects.has(key) : existsSync(join(dir!, key)),
    close() {
      if (dir) rmSync(dir, { recursive: true });
      fake?.stop();
    },
  };
}

const cleanup = "assignments.cleanupUploads", filePurge = "assignments.purgeFiles", photoPurge = "photos.purge";
const config = testConfig();
let files: Store, photos: Store, database: TestDatabase, boss: PgBoss;
let repair: ((event: RunEvent) => void) | undefined;
const alerts: string[] = [];

beforeAll(async () => {
  files = store(); photos = store();
  config.assignmentBucket = files.config; config.photoBucket = photos.config;
  database = await testDatabase();
  boss = createBoss(database.db.$client, { sendOnly: true }); // no clock-triggered runs; workers consume our real jobs
  await boss.start();
  await startWorker(boss, {
    deps: { db: database.db, config, boss }, crons: crons.filter(({ name }) => name === cleanup),
    jobs: jobs.filter(({ name }) => name === photoPurge || name === filePurge), retryDelaySeconds: 0,
    alert: async (name) => { alerts.push(name); }, onRun: (event) => repair?.(event),
  });
});
afterAll(async () => {
  await boss?.stop({ graceful: false, close: false });
  await database?.drop(); files?.close(); photos?.close();
});

it("drains expired pending rows and both prefixes, including old uploads with no row or presign job", async () => {
  const now = Date.now(), old = now - 25 * 3_600_000;
  const submitted = "submissions/member/submitted", pending = "submissions/member/new-row", late = "submissions/member/late";
  const orphan = "submissions/member/orphan", fresh = "submissions/member/fresh", outside = "league/private";
  const attached = "photos/z/attached", stray = "photos/z/stray", claimed = "photos/z/claimed";
  // A full first page with nothing to delete must not hide the older orphan on the second page.
  for (let n = 0; n < 200; ++n) photos.put(`photos/a/${n}`, now);
  for (const key of [attached, stray, claimed, outside]) photos.put(key, old);
  const expired = Array.from({ length: 201 }, (_, n) => `submissions/member/expired-${n}`);
  for (const key of [submitted, pending, late, orphan, outside, expired[200]!]) files.put(key, old);
  files.put(fresh, now);
  const row = (storageId: string, createdAt: number, submissionId?: string) => ({
    assignmentId: "assignment", ownerId: "member", name: "report.pdf", contentType: "application/pdf", size: 1, storageId, createdAt, submissionId,
  });
  await database.db.insert(submissionFiles).values([...expired.map((key) => row(key, old)), row(submitted, old, "submitted"), row(pending, now)]);
  const profile = { fullName: "Member", campus: "IPB", studyProgram: "Program", nextStep: 4 as const, revision: 1, updatedAt: now };
  await database.db.insert(memberProfiles).values({ ...profile, ownerId: "owner", photoStorageId: attached });

  await boss.pauseQueue(filePurge); await boss.pauseQueue(photoPurge);
  try {
    await boss.send(cleanup, { trigger: "cron" });
    expect(await boss.drain(cleanup, { timeoutSeconds: 10 })).toMatchObject({ failed: 0, timedOut: false });
    expect((await database.db.select({ key: submissionFiles.storageId }).from(submissionFiles)).map(({ key }) => key).sort()).toEqual([pending, submitted]);
    // Claim two objects between listing and deletion: their queue entries must not win over their owners.
    await database.db.insert(submissionFiles).values(row(late, now));
    await database.db.insert(memberProfiles).values({ ...profile, ownerId: "late", photoStorageId: claimed });
  } finally {
    await boss.resumeQueue(filePurge); await boss.resumeQueue(photoPurge);
  }
  expect(await boss.drain({ timeoutSeconds: 15 })).toMatchObject({ failed: 0, timedOut: false });
  expect(files.has(orphan)).toBe(false); expect(files.has(expired[200]!)).toBe(false);
  for (const key of [submitted, pending, late, fresh, outside]) expect(files.has(key)).toBe(true);
  expect(photos.has(stray)).toBe(false);
  for (const key of [attached, claimed, "photos/a/0", outside]) expect(photos.has(key)).toBe(true);
  expect(alerts).toEqual([]);
}, 30_000);

it("retries purges with missing worker buckets and safely replays deletions, including legacy account files", async () => {
  const legacy = "deleted-owner/laporan.pdf", photo = "photos/deleted-owner/old", other = "league/private";
  files.put(legacy, Date.now()); photos.put(photo, Date.now()); files.put(other, Date.now());
  const fileData = { keys: [legacy, `submissions/member/../../${other}`, other] }, photoData = { keys: [photo] };
  config.photoBucket = null; config.assignmentBucket = null;
  repair = ({ name, outcome }) => {
    if (outcome !== "failed") return;
    if (name === filePurge) config.assignmentBucket = files.config;
    if (name === photoPurge) config.photoBucket = photos.config;
  };
  try {
    const a = await boss.send(filePurge, fileData), b = await boss.send(photoPurge, photoData);
    expect((await boss.drain({ timeoutSeconds: 10 })).timedOut).toBe(false);
    for (const [name, id] of [[filePurge, a!], [photoPurge, b!]] as const) {
      expect(await boss.getJobById(name, id)).toMatchObject({ state: "completed", retryCount: 1 });
    }
    // Both deletes can be replayed after the objects are gone, without stepping into another namespace.
    await boss.send(filePurge, fileData); await boss.send(photoPurge, photoData);
    expect(await boss.drain({ timeoutSeconds: 10 })).toMatchObject({ failed: 0, timedOut: false });
    expect(files.has(legacy)).toBe(false); expect(photos.has(photo)).toBe(false); expect(files.has(other)).toBe(true);
    config.photoBucket = files.config;
    files.put(legacy, Date.now()); files.put(photo, Date.now());
    await boss.send(filePurge, { keys: [legacy, photo] });
    expect(await boss.drain({ timeoutSeconds: 10 })).toMatchObject({ failed: 0, timedOut: false });
    expect(files.has(legacy)).toBe(true); expect(files.has(photo)).toBe(true);
    expect(alerts).toEqual([]);
  } finally {
    repair = undefined; config.assignmentBucket = files.config; config.photoBucket = photos.config;
  }
}, 30_000);
