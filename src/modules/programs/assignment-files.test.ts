// Convex assignments.test.ts, using the signed R2 flow against a local bucket.
import { afterAll, afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import { toJakartaInput } from "../../../packages/shared/src/lib/assignment";
import { account, type Account } from "../../../test/accounts";
import { type ApiTest, apiTest } from "../../../test/api";
import { testConfig } from "../../../test/config";
import { fakeBucket } from "../../../test/r2";
import { submissionFiles } from "../../db/schema/programs";
import { jobHandlers } from "../../jobs/handlers";
import { cleanupUploads } from "./assignment-jobs";
import * as tasks from "./assignments";

const bucket = fakeBucket("task-files");
const env = { ...bucket.env, ASSIGNMENT_SUBMISSIONS_BUCKET: "task-files", APPRECIATION_ADMIN_EMAILS: "owner@example.com" };
const hour = 3_600_000;
const values = () => ({ title: "Bangun landing page", description: "Kerjakan.", dueAt: toJakartaInput(Date.now() + 48 * hour) });
let current: ApiTest;
afterAll(() => bucket.stop());
afterEach(async () => { setSystemTime(); bucket.objects.clear(); bucket.failDeletes = false; await current?.database.drop(); });

async function world() {
  const t = current = await apiTest(env, { queue: true });
  const owner = await account(t, "owner@example.com");
  const member = await account(t, "member@example.com");
  const other = await account(t, "other@example.com");
  const worker = { db: t.database.db, config: testConfig(env), signal: new AbortController().signal };
  return { t, owner, member, other, worker };
}

async function upload(caller: Account, assignmentId: string, contentType = "application/pdf", size = 2048) {
  const { url, storageId } = await caller.mutation(tasks.generateUploadUrl, { assignmentId, contentType, size });
  expect(new URL(url).searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;content-type;host;if-none-match");
  const res = await fetch(url, { method: "PUT", body: new Uint8Array(size), headers: { "content-type": contentType, "if-none-match": "*" } });
  expect(res.ok).toBe(true);
  return storageId;
}

async function attach(member: Account, id: string, name = "laporan.pdf", type = "application/pdf") {
  const storageId = await upload(member, id, type);
  const result = await member.action(tasks.attachFile, { assignmentId: id, storageId, name });
  if ("error" in result) throw new Error(result.error);
  return result.fileId;
}

const stored = (t: ApiTest, id: string) =>
  t.run(async (tx) => (await tx.select().from(submissionFiles).where(eq(submissionFiles.id, id)))[0] ?? null);

describe("assignment files and answers", () => {
  it("validates metadata and ownership, refuses oversized uploads and deletes refused files", async () => {
    const { t, owner, member, other, worker } = await world();
    const id = await owner.mutation(tasks.create, { values: values(), publish: true });
    await expect(member.mutation(tasks.generateUploadUrl, { assignmentId: id, contentType: "application/pdf", size: 10 * 1024 * 1024 + 1 })).rejects.toThrow("maksimal 10 MB");
    const rejected = await upload(member, id, "application/octet-stream");
    expect(await member.action(tasks.attachFile, { assignmentId: id, storageId: rejected, name: "virus.exe" })).toEqual({ error: expect.stringContaining("Gunakan PDF") });
    const purge = jobHandlers["assignments.purgeFiles"]!;
    const [job] = await t.sent("assignments.purgeFiles");
    bucket.failDeletes = true;
    await expect(purge(worker, job)).rejects.toThrow("500");
    bucket.failDeletes = false;
    await purge(worker, job);
    expect(bucket.objects.has(rejected)).toBe(false);
    const storageId = await upload(member, id);
    const first = await member.action(tasks.attachFile, { assignmentId: id, storageId, name: "a/b\\laporan.pdf" });
    expect(await member.action(tasks.attachFile, { assignmentId: id, storageId, name: "laporan.pdf" })).toEqual(first);
    await expect(other.action(tasks.attachFile, { assignmentId: id, storageId, name: "curian.pdf" })).rejects.toThrow("tidak ditemukan");
    expect((await member.query(tasks.get, { id }))?.files[0]).toMatchObject({ name: "ablaporan.pdf", attached: false });
  });

  it("keeps assignments with submissions out of draft and deletion", async () => {
    const { t, owner, member } = await world();
    const id = await owner.mutation(tasks.create, { values: values(), publish: true });
    await member.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "Selesai", fileIds: [] });
    await expect(owner.mutation(tasks.setStatus, { id, revision: 0, status: "draft" })).rejects.toThrow("tidak bisa dikembalikan");
    await expect(owner.mutation(tasks.remove, { id, revision: 0 })).rejects.toThrow("tidak bisa dihapus");
    const empty = await owner.mutation(tasks.create, { values: values(), publish: true });
    const pending = await attach(member, empty);
    await owner.mutation(tasks.remove, { id: empty, revision: 0 });
    expect(await stored(t, pending)).toBeNull();
  });

  it("replaces files on resubmission and is retry-safe", async () => {
    const { t, owner, member } = await world();
    const id = await owner.mutation(tasks.create, { values: values(), publish: true });
    const first = await attach(member, id, "v1.pdf");
    const submissionId = await member.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "Versi 1", fileIds: [first] });
    expect(await member.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "Versi 1", fileIds: [first] })).toBe(submissionId);
    await expect(member.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "Tab lama", fileIds: [] })).rejects.toThrow("berubah");
    await expect(member.mutation(tasks.removeFile, { fileId: first })).rejects.toThrow("bagian dari kiriman");

    const second = await attach(member, id, "v2.zip", "application/zip");
    const firstStorage = (await stored(t, first))!.storageId;
    await member.mutation(tasks.submit, { assignmentId: id, revision: 1, answer: "Versi 2", fileIds: [second] });
    expect(await stored(t, first)).toBeNull();
    const worker = { db: t.database.db, config: testConfig(env), signal: new AbortController().signal };
    for (const data of await t.sent("assignments.purgeFiles")) await jobHandlers["assignments.purgeFiles"]!(worker, data);
    expect(bucket.objects.has(firstStorage)).toBe(false);
    expect((await member.query(tasks.get, { id }))?.files.map((file) => file.name)).toEqual(["v2.zip"]);
  });

  it("stores rich answers through the allowlist and derives the plain text", async () => {
    const { owner, member } = await world();
    const id = await owner.mutation(tasks.create, { values: values(), publish: true });
    const doc = { type: "doc", content: [
      { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Hasil" }] },
      { type: "paragraph", content: [{ type: "text", text: "Demo", marks: [{ type: "bold" }, { type: "link", attrs: { href: "javascript:alert(1)" } }] }] },
    ] };
    await member.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "ignored", answerDoc: JSON.stringify(doc), fileIds: [] });
    const saved = (await member.query(tasks.get, { id }))?.submission;
    expect(saved?.answer).toBe("Hasil\nDemo");
    expect(JSON.parse(saved!.answerDoc!).content[1].content[0]).toEqual({ type: "text", text: "Demo", marks: [{ type: "bold" }] });

    await expect(member.mutation(tasks.submit, { assignmentId: id, revision: 1, answer: "", answerDoc: JSON.stringify({ type: "doc", content: [{ type: "image", attrs: { src: "https://x" } }] }), fileIds: [] })).rejects.toThrow("Format jawaban");
    const long = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x".repeat(5001) }] }] };
    await expect(member.mutation(tasks.submit, { assignmentId: id, revision: 1, answer: "", answerDoc: JSON.stringify(long), fileIds: [] })).rejects.toThrow("maksimal 5000");
    const empty = { type: "doc", content: [{ type: "paragraph" }] };
    await expect(member.mutation(tasks.submit, { assignmentId: id, revision: 1, answer: "", answerDoc: JSON.stringify(empty), fileIds: [] })).rejects.toThrow("Tulis jawaban");

    // A tab from before rich answers sends plain text, which clears the stored document.
    await member.mutation(tasks.submit, { assignmentId: id, revision: 1, answer: "Teks biasa", fileIds: [] });
    const plain = (await member.query(tasks.get, { id }))?.submission;
    expect(plain).toMatchObject({ answer: "Teks biasa", answerDoc: null, revision: 2 });
  });

  it("removes pending and unclaimed uploads after a day, keeping submitted work", async () => {
    const { t, owner, member } = await world();
    const id = await owner.mutation(tasks.create, { values: values(), publish: true });
    const kept = await attach(member, id, "kirim.pdf");
    const pending = await attach(member, id, "lupa.pdf");
    const stray = await upload(member, id);
    await member.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "", fileIds: [kept] });
    const worker = { db: t.database.db, config: testConfig(env), signal: new AbortController().signal };
    await t.mutation(cleanupUploads, {});
    expect(await stored(t, pending)).not.toBeNull();

    setSystemTime(Date.now() + 25 * hour);
    await t.mutation(cleanupUploads, {});
    for (const data of await t.sent("assignments.cleanupUploads")) await t.mutation(cleanupUploads, { key: String(data.key) });
    for (const data of await t.sent("assignments.purgeFiles")) await jobHandlers["assignments.purgeFiles"]!(worker, data);
    expect(await stored(t, pending)).toBeNull();
    expect(bucket.objects.has(stray)).toBe(false);
    const submitted = await stored(t, kept);
    expect(bucket.objects.has(submitted!.storageId)).toBe(true);
    expect(bucket.objects.size).toBe(1);
  });
});
