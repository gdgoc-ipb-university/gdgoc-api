// Convex assignments.test.ts, using the signed R2 flow against a local bucket.
import { afterAll, afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import { toJakartaInput } from "../../../packages/shared/src/lib/assignment";
import { type SubmissionFilter } from "../../../packages/shared/src/lib/assignment";
import { seedRoles } from "../access/seed";
import { setActive } from "../dashboard/manage";
import { memberProfiles } from "../../db/schema/members";
import { assignments, submissionReviews } from "../../db/schema/programs";
import { giveRole, account, type Account } from "../../../test/accounts";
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
const values = (dueAt = Date.now() + 48 * hour) => ({ title: "Bangun landing page", description: "Kerjakan.", dueAt: toJakartaInput(dueAt) });
let current: ApiTest;
afterAll(() => bucket.stop());
afterEach(async () => { setSystemTime(); bucket.objects.clear(); bucket.failDeletes = false; await current?.database.drop(); });

async function world() {
  const t = current = await apiTest(env, { queue: true });
  await t.mutation(seedRoles, {});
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

  it("refuses a missing object and a removed file ID without recording a submission", async () => {
    const { t, owner, member, other } = await world();
    const id = await owner.mutation(tasks.create, { values: values(), publish: true });
    const { storageId } = await member.mutation(tasks.generateUploadUrl, { assignmentId: id, size: 2048, contentType: "application/pdf" });
    await expect(member.action(tasks.attachFile, { assignmentId: id, storageId, name: "absent.pdf" })).rejects.toThrow("File tidak ditemukan");
    const fileId = await attach(member, id);
    await other.mutation(tasks.removeFile, { fileId });
    expect(await stored(t, fileId)).not.toBeNull();
    await member.mutation(tasks.removeFile, { fileId });
    await member.mutation(tasks.removeFile, { fileId });
    expect(await stored(t, fileId)).toBeNull();
    await expect(member.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "Selesai", fileIds: [fileId] })).rejects.toThrow("file tidak ditemukan");
    expect((await member.query(tasks.get, { id }))?.submission).toBeNull();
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

const page = { numItems: 20, cursor: null };
const everySubmission = { search: "", review: "all", page: 1, pageSize: 100 } as const;

describe("rich feedback and revision notes (#288)", () => {
  const paragraph = (text: string, marks?: unknown[]) => ({ type: "paragraph", content: [{ type: "text", text, ...(marks ? { marks } : {}) }] });
  const doc = (...content: unknown[]) => JSON.stringify({ type: "doc", content });

  it("stores the document with its plain text, in the history too, and an older tab's plain text clears it", async () => {
    const { t, owner, member } = await world();
    const id = await owner.mutation(tasks.create, { values: values(), publish: true });
    await member.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "Versi 1", fileIds: [] });
    const [row] = (await owner.query(tasks.submissions, { id, ...everySubmission })).rows;
    const link = paragraph("Lihat contoh", [{ type: "link", attrs: { href: "https://example.com/contoh" } }]);
    await owner.mutation(tasks.review, { submissionId: row.id, submissionRevision: 1, score: 90, feedback: "diabaikan", feedbackDoc: doc(paragraph("Rapi.", [{ type: "bold" }]), link, { type: "paragraph" }) });
    const reviewed = (await member.query(tasks.get, { id }))?.submission;
    expect(reviewed?.feedback).toBe("Rapi.\nLihat contoh");
    expect(JSON.parse(reviewed!.feedbackDoc!)).toEqual({ type: "doc", content: [paragraph("Rapi.", [{ type: "bold" }]), link] });
    expect((await owner.query(tasks.submissions, { id, ...everySubmission })).rows[0].feedbackDoc).toBe(reviewed!.feedbackDoc);

    await owner.mutation(tasks.requestRevision, { submissionId: row.id, submissionRevision: 1, note: "", noteDoc: doc(link) });
    expect((await member.query(tasks.get, { id }))?.submission).toMatchObject({ score: 90, feedback: "Lihat contoh", feedbackDoc: doc(link), revisionRequestedAt: expect.any(Number) });
    const history = await t.run((tx) => tx.select().from(submissionReviews).where(eq(submissionReviews.submissionId, row.id)).orderBy(submissionReviews.createdAt, submissionReviews.creationTime));
    expect(history.map((entry) => [entry.feedback, entry.feedbackDoc])).toEqual([["Rapi.\nLihat contoh", reviewed!.feedbackDoc], ["Lihat contoh", doc(link)]]);

    await owner.mutation(tasks.review, { submissionId: row.id, submissionRevision: 1, score: 80, feedback: " Teks biasa " });
    expect((await member.query(tasks.get, { id }))?.submission).toMatchObject({ feedback: "Teks biasa", feedbackDoc: null });
  });

  it("counts the limit as the editor does, and refuses unknown documents and empty notes", async () => {
    const { owner, member } = await world();
    const id = await owner.mutation(tasks.create, { values: values(), publish: true });
    await member.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "Versi 1", fileIds: [] });
    const [row] = (await owner.query(tasks.submissions, { id, ...everySubmission })).rows;
    const lines = (count: number) => Array.from({ length: count }, () => paragraph("abcd"));
    const review = (feedbackDoc: string) => owner.mutation(tasks.review, { submissionId: row.id, submissionRevision: 1, feedback: "", feedbackDoc });
    // 500 lines of four characters is 2,000 for the editor, though the plain text adds 499 line breaks.
    await review(doc(...lines(500)));
    await expect(review(doc(...lines(500), paragraph("x")))).rejects.toThrow("2000 karakter");
    await expect(review(doc({ type: "image", attrs: { src: "https://x" } }))).rejects.toThrow("Format umpan balik tidak dikenali");
    await expect(owner.mutation(tasks.requestRevision, { submissionId: row.id, submissionRevision: 1, note: "isi lama", noteDoc: doc({ type: "paragraph" }) })).rejects.toThrow("perlu direvisi");
  });
});

describe("assignment reviews", () => {
  it("submits text with files, flags late work, and shows it only to the owner and admins", async () => {
    const { owner, member, other } = await world();
    const id = await owner.mutation(tasks.create, { values: values(Date.now() + hour), publish: true });
    const fileId = await attach(member, id);
    await expect(other.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "", fileIds: [fileId] })).rejects.toThrow("tidak ditemukan");
    await expect(member.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: " ", fileIds: [] })).rejects.toThrow("Tulis jawaban");
    await member.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "Link demo ada di laporan.", fileIds: [fileId] });

    const mine = await member.query(tasks.get, { id });
    expect(mine?.submission).toMatchObject({ answer: "Link demo ada di laporan.", revision: 1, late: false });
    expect(mine?.files).toEqual([expect.objectContaining({ name: "laporan.pdf", attached: true, url: expect.any(String) })]);
    expect((await other.query(tasks.get, { id }))?.submission).toBeNull();
    expect((await other.query(tasks.get, { id }))?.files).toEqual([]);
    await expect(member.query(tasks.submissions, { id, ...everySubmission })).rejects.toThrow("hanya untuk pemegang izin");

    setSystemTime(Date.now() + 2 * hour);
    await member.mutation(tasks.submit, { assignmentId: id, revision: 1, answer: "Revisi setelah tenggat.", fileIds: [fileId] });
    const [row] = (await owner.query(tasks.submissions, { id, ...everySubmission })).rows;
    expect(row).toMatchObject({ name: "member", email: "member@example.com", answer: "Revisi setelah tenggat.", late: true });
    expect(row.files).toHaveLength(1);
    expect((await owner.query(tasks.adminList, { paginationOpts: page })).page[0]).toMatchObject({ submissionCount: 1, lateCount: 1 });
    expect((await member.query(tasks.list, {}))[0]).toMatchObject({ late: true, submittedAt: expect.any(Number) });
  });

  it("lets staff score and comment on a submission, keeps history, and flags resubmissions", async () => {
    const { t, owner, member, other } = await world();
    const id = await owner.mutation(tasks.create, { values: { ...values(), maxScore: "50" }, publish: true });
    await member.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "Versi 1", fileIds: [] });
    const [first] = (await owner.query(tasks.submissions, { id, ...everySubmission })).rows;
    expect(first).toMatchObject({ revision: 1, score: null, feedback: null, reviewedAt: null, reviewerName: null, stale: false });
    await expect(member.mutation(tasks.review, { submissionId: first.id, submissionRevision: 1, score: 40, feedback: "" })).rejects.toThrow("hanya untuk pemegang izin");
    await expect(owner.mutation(tasks.review, { submissionId: first.id, submissionRevision: 1, score: 60, feedback: "" })).rejects.toThrow("0 sampai 50");
    await expect(owner.mutation(tasks.review, { submissionId: first.id, submissionRevision: 1, score: 4.5, feedback: "" })).rejects.toThrow("bilangan bulat");
    await expect(owner.mutation(tasks.review, { submissionId: first.id, submissionRevision: 1, feedback: "  " })).rejects.toThrow("Isi nilai");
    await owner.mutation(tasks.review, { submissionId: first.id, submissionRevision: 1, score: 45, feedback: " Rapi. Tambahkan pengujian. " });

    const mine = await member.query(tasks.get, { id });
    expect(mine?.submission).toMatchObject({ score: 45, feedback: "Rapi. Tambahkan pengujian.", reviewerName: "owner", stale: false, reviewedAt: expect.any(Number) });
    expect(mine?.assignment.maxScore).toBe(50);
    expect((await member.query(tasks.list, {}))[0]).toMatchObject({ score: 45, maxScore: 50, stale: false });
    expect((await other.query(tasks.get, { id }))?.submission).toBeNull();
    expect((await owner.query(tasks.adminList, { paginationOpts: page })).page[0]).toMatchObject({ reviewedCount: 1 });

    // A resubmission keeps the score but is flagged, and a review of the old revision is refused.
    setSystemTime(Date.now() + hour);
    await member.mutation(tasks.submit, { assignmentId: id, revision: 1, answer: "Versi 2", fileIds: [] });
    expect((await member.query(tasks.get, { id }))?.submission).toMatchObject({ score: 45, stale: true });
    expect((await owner.query(tasks.adminList, { paginationOpts: page })).page[0]).toMatchObject({ reviewedCount: 0 });
    await expect(owner.mutation(tasks.review, { submissionId: first.id, submissionRevision: 1, score: 50, feedback: "" })).rejects.toThrow("memperbarui kirimannya");
    await owner.mutation(tasks.review, { submissionId: first.id, submissionRevision: 2, feedback: "Versi 2 lebih jelas." });
    expect((await member.query(tasks.get, { id }))?.submission).toMatchObject({ score: null, feedback: "Versi 2 lebih jelas.", stale: false });
    const history = await t.run((tx) => tx.select().from(submissionReviews).where(eq(submissionReviews.submissionId, first.id)).orderBy(submissionReviews.createdAt, submissionReviews.creationTime));
    expect(history.map((row) => [row.score ?? null, row.feedback])).toEqual([[45, "Rapi. Tambahkan pengujian."], [null, "Versi 2 lebih jelas."]]);
  });

  it("scores through a rubric: points per criterion, total as the score, and the rubric's sum as the maximum", async () => {
    const { t, owner, member } = await world();
    const rubric = [{ name: " Kejelasan masalah ", max: "40" }, { name: "Eksekusi", max: "60" }];
    await expect(owner.mutation(tasks.create, { values: { ...values(), rubric: [{ name: "", max: "10" }] }, publish: true })).rejects.toThrow("Lengkapi isian");
    await expect(owner.mutation(tasks.create, { values: { ...values(), rubric: [{ name: "A", max: "0" }] }, publish: true })).rejects.toThrow("Lengkapi isian");
    const id = await owner.mutation(tasks.create, { values: { ...values(), maxScore: "7", rubric }, publish: true });
    const detail = await member.query(tasks.get, { id });
    expect(detail?.assignment).toMatchObject({ maxScore: 100, rubric: [{ name: "Kejelasan masalah", max: 40 }, { name: "Eksekusi", max: 60 }] });
    await member.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "Brief", fileIds: [] });
    const [row] = (await owner.query(tasks.submissions, { id, ...everySubmission })).rows;
    await expect(owner.mutation(tasks.review, { submissionId: row.id, submissionRevision: 1, score: 80, feedback: "" })).rejects.toThrow("memakai rubrik");
    await expect(owner.mutation(tasks.review, { submissionId: row.id, submissionRevision: 1, points: [30], feedback: "" })).rejects.toThrow("2 kriteria");
    await expect(owner.mutation(tasks.review, { submissionId: row.id, submissionRevision: 1, points: [30, 61], feedback: "" })).rejects.toThrow("Eksekusi");
    await owner.mutation(tasks.review, { submissionId: row.id, submissionRevision: 1, points: [30, 55], feedback: "Bagus." });
    const scored = [{ name: "Kejelasan masalah", max: 40, points: 30 }, { name: "Eksekusi", max: 60, points: 55 }];
    expect((await member.query(tasks.get, { id }))?.submission).toMatchObject({ score: 85, breakdown: scored, feedback: "Bagus." });
    expect((await owner.query(tasks.submissions, { id, ...everySubmission })).rows[0]).toMatchObject({ score: 85, breakdown: scored });
    // Editing the rubric later keeps the criteria the review was scored against.
    await owner.mutation(tasks.update, { id, revision: 0, values: { ...values(), rubric: [{ name: "Masalah", max: "50" }, { name: "Eksekusi", max: "50" }] } });
    expect((await member.query(tasks.get, { id }))?.submission).toMatchObject({ score: 85, breakdown: scored });
    // Feedback alone clears the points along with the score.
    await owner.mutation(tasks.review, { submissionId: row.id, submissionRevision: 1, feedback: "Lihat catatan." });
    expect((await member.query(tasks.get, { id }))?.submission).toMatchObject({ score: null, breakdown: null });
    const history = await t.run((tx) => tx.select().from(submissionReviews).where(eq(submissionReviews.submissionId, row.id)).orderBy(submissionReviews.createdAt, submissionReviews.creationTime));
    expect(history.map((entry) => entry.breakdown ?? null)).toEqual([scored, null]);
    // Removing the rubric falls back to a plain maximum, and points from a tab that still shows the rubric are refused.
    await owner.mutation(tasks.update, { id, revision: 1, values: { ...values(), maxScore: "10", rubric: [] } });
    await expect(owner.mutation(tasks.review, { submissionId: row.id, submissionRevision: 1, points: [5, 5], feedback: "" })).rejects.toThrow("tidak lagi memakai rubrik");
    expect((await member.query(tasks.get, { id }))?.assignment).toMatchObject({ maxScore: 10 });
    expect((await member.query(tasks.get, { id }))?.assignment.rubric).toBeNull();
  });

  it("exports every submission with its review for staff, with emails for owners only", async () => {
    const { t, owner, member, other } = await world();
    const admin = await account(t, "admin@example.com");
    await giveRole(t, owner, admin.id, "admin");
    const id = await owner.mutation(tasks.create, { values: { ...values(), rubric: [{ name: "Ide", max: "40" }, { name: "Eksekusi", max: "60" }] }, publish: true });
    const fileId = await attach(member, id, "laporan.pdf");
    await member.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "Brief", fileIds: [fileId] });
    await other.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "Brief lain", fileIds: [] });
    const [first] = (await owner.query(tasks.submissions, { id, ...everySubmission })).rows.filter((row) => row.email === "member@example.com");
    await owner.mutation(tasks.review, { submissionId: first.id, submissionRevision: 1, points: [30, 50], feedback: "Rapi." });

    await expect(member.query(tasks.exportPage, { id, paginationOpts: page })).rejects.toThrow("hanya untuk pemegang izin");
    const firstPage = await owner.query(tasks.exportPage, { id, paginationOpts: { numItems: 1, cursor: null } });
    expect(firstPage).toMatchObject({ includesEmail: true, isDone: false });
    const rest = await owner.query(tasks.exportPage, { id, paginationOpts: { numItems: 1, cursor: firstPage.continueCursor } });
    const rows = [...firstPage.page, ...rest.page];
    expect(rows.find((row) => row.email === "member@example.com")).toMatchObject({
      name: "member", campus: "IPB University", score: 80, feedback: "Rapi.", reviewerName: "owner", fileNames: ["laporan.pdf"],
      breakdown: [{ name: "Ide", max: 40, points: 30 }, { name: "Eksekusi", max: 60, points: 50 }],
    });
    expect(rows.find((row) => row.email === "other@example.com")).toMatchObject({ score: null, breakdown: null, reviewedAt: null, fileNames: [] });
    const forAdmin = await admin.query(tasks.exportPage, { id, paginationOpts: page });
    expect(forAdmin.includesEmail).toBe(false);
    expect(forAdmin.page.map((row) => row.email)).toEqual(["", ""]);
  });

  it("reopens one member's submission on a revision request, even after closing, until they resubmit", async () => {
    const { t, owner, member, other } = await world();
    const id = await owner.mutation(tasks.create, { values: values(), publish: true });
    await member.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "Versi pertama", fileIds: [] });
    await other.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "Versi lain", fileIds: [] });
    const rows = (await owner.query(tasks.submissions, { id, ...everySubmission })).rows;
    const mine = rows.find((row) => row.email === "member@example.com")!;
    await owner.mutation(tasks.review, { submissionId: mine.id, submissionRevision: 1, score: 70, feedback: "" });

    await expect(member.mutation(tasks.requestRevision, { submissionId: mine.id, submissionRevision: 1, note: "Revisi" })).rejects.toThrow("hanya untuk pemegang izin");
    await expect(owner.mutation(tasks.requestRevision, { submissionId: mine.id, submissionRevision: 1, note: "  " })).rejects.toThrow("perlu direvisi");
    await expect(owner.mutation(tasks.requestRevision, { submissionId: mine.id, submissionRevision: 0, note: "Revisi" })).rejects.toThrow("Muat ulang");
    await owner.mutation(tasks.requestRevision, { submissionId: mine.id, submissionRevision: 1, note: "Tambahkan pengujian." });
    expect((await member.query(tasks.get, { id }))?.submission).toMatchObject({ score: 70, feedback: "Tambahkan pengujian.", revisionRequestedAt: expect.any(Number), stale: false });
    expect((await member.query(tasks.list, {}))[0]).toMatchObject({ revisionRequestedAt: expect.any(Number) });
    expect((await owner.query(tasks.adminList, { paginationOpts: page })).page[0]).toMatchObject({ submissionCount: 2, reviewedCount: 0 });

    // Closing stops everyone except the member asked to revise.
    await owner.mutation(tasks.setStatus, { id, revision: 0, status: "closed" });
    await expect(other.mutation(tasks.submit, { assignmentId: id, revision: 1, answer: "Terlambat", fileIds: [] })).rejects.toThrow("ditutup");
    await expect(other.mutation(tasks.generateUploadUrl, { assignmentId: id, size: 512, contentType: "application/pdf" })).rejects.toThrow("ditutup");
    await member.mutation(tasks.generateUploadUrl, { assignmentId: id, size: 512, contentType: "application/pdf" });
    await attach(member, id, "revisi.pdf");
    await member.mutation(tasks.submit, { assignmentId: id, revision: 1, answer: "Versi kedua", fileIds: [] });
    expect((await member.query(tasks.get, { id }))?.submission).toMatchObject({ revision: 2, score: 70, revisionRequestedAt: null, stale: true });
    await expect(member.mutation(tasks.submit, { assignmentId: id, revision: 2, answer: "Versi ketiga", fileIds: [] })).rejects.toThrow("ditutup");

    // A request can be withdrawn before the member answers it.
    await owner.mutation(tasks.requestRevision, { submissionId: mine.id, submissionRevision: 2, note: "Satu lagi." });
    await owner.mutation(tasks.cancelRevision, { submissionId: mine.id });
    expect((await member.query(tasks.get, { id }))?.submission).toMatchObject({ revisionRequestedAt: null });
    await expect(member.mutation(tasks.submit, { assignmentId: id, revision: 2, answer: "Versi ketiga", fileIds: [] })).rejects.toThrow("ditutup");

    const history = await t.run((tx) => tx.select().from(submissionReviews).where(eq(submissionReviews.submissionId, mine.id)).orderBy(submissionReviews.createdAt, submissionReviews.creationTime));
    expect(history.map((entry) => [entry.score ?? null, entry.feedback, entry.revisionRequested ?? false])).toEqual([[70, "", false], [70, "Tambahkan pengujian.", true], [70, "Satu lagi.", true]]);
  });

  it("lets members staff add as reviewers score one assignment, without emails and without managing it", async () => {
    const { t, owner, member, other } = await world();
    const mentor = await account(t, "mentor@example.com");
    const admin = await account(t, "admin@example.com");
    await giveRole(t, owner, admin.id, "admin");
    const id = await owner.mutation(tasks.create, { values: values(), publish: true });
    const elsewhere = await owner.mutation(tasks.create, { values: { ...values(), title: "Tugas lain" }, publish: true });
    await member.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "Jawaban", fileIds: [] });
    await member.mutation(tasks.submit, { assignmentId: elsewhere, revision: 0, answer: "Jawaban lain", fileIds: [] });

    // Before the grant the mentor is an ordinary member.
    await expect(mentor.query(tasks.submissions, { id, ...everySubmission })).rejects.toThrow("penilai tugas ini");
    await expect(mentor.mutation(tasks.setReviewer, { id, ownerId: mentor.id, reviewer: true })).rejects.toThrow("hanya untuk pemegang izin");
    await expect(owner.mutation(tasks.setReviewer, { id, ownerId: admin.id, reviewer: true })).rejects.toThrow("sudah bisa menilai");
    await expect(owner.mutation(tasks.setReviewer, { id, ownerId: "missing", reviewer: true })).rejects.toThrow("tidak ditemukan");
    await owner.mutation(tasks.setReviewer, { id, ownerId: mentor.id, reviewer: true });
    await owner.mutation(tasks.setReviewer, { id, ownerId: mentor.id, reviewer: true }); // already a reviewer: no-op
    expect((await owner.query(tasks.get, { id }))?.reviewers).toEqual([{ ownerId: mentor.id, name: "mentor" }]);

    const detail = await mentor.query(tasks.get, { id });
    expect(detail).toMatchObject({ canManage: false, canReview: true, reviewers: [] });
    const [row] = (await mentor.query(tasks.submissions, { id, ...everySubmission })).rows;
    expect(row).toMatchObject({ name: "member", email: "", answer: "Jawaban" });
    expect((await mentor.query(tasks.exportPage, { id, paginationOpts: page })).includesEmail).toBe(false);
    expect(await mentor.query(tasks.reviewing, {})).toMatchObject([{ id: id, submissionCount: 1, waiting: 1 }]);

    await mentor.mutation(tasks.review, { submissionId: row.id, submissionRevision: 1, score: 80, feedback: "Rapi." });
    await mentor.mutation(tasks.requestRevision, { submissionId: row.id, submissionRevision: 1, note: "Tambahkan contoh." });
    await mentor.mutation(tasks.cancelRevision, { submissionId: row.id });
    expect((await member.query(tasks.get, { id }))?.submission).toMatchObject({ score: 80, reviewerName: "mentor", revisionRequestedAt: null });

    // Nothing beyond this assignment's reviews.
    const [other_] = (await owner.query(tasks.submissions, { id: elsewhere, ...everySubmission })).rows;
    await expect(mentor.mutation(tasks.review, { submissionId: other_.id, submissionRevision: 1, score: 10, feedback: "" })).rejects.toThrow("penilai tugas ini");
    await expect(mentor.mutation(tasks.setStatus, { id, revision: 0, status: "closed" })).rejects.toThrow("hanya untuk pemegang izin");
    await expect(mentor.mutation(tasks.update, { id, revision: 0, values: values() })).rejects.toThrow("hanya untuk pemegang izin");

    // Removing the grant ends access; deactivated members cannot be added.
    await owner.mutation(tasks.setReviewer, { id, ownerId: mentor.id, reviewer: false });
    await expect(mentor.query(tasks.submissions, { id, ...everySubmission })).rejects.toThrow("penilai tugas ini");
    expect(await mentor.query(tasks.reviewing, {})).toEqual([]);
    await owner.mutation(setActive, { ownerId: other.id, active: false });
    await expect(owner.mutation(tasks.setReviewer, { id, ownerId: other.id, reviewer: true })).rejects.toThrow("Aktifkan kembali");
  });

});

describe("a task's submissions a page at a time (#685)", () => {
  it("counts each review state after the name search, newest first, and pages", async () => {
    const { t, owner, member, other } = await world();
    const third = await account(t, "third@example.com");
    const id = await owner.mutation(tasks.create, { values: values(), publish: true });
    for (const who of [member, other, third]) await who.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "Selesai", fileIds: [] });
    const list = (args: Partial<{ search: string; review: SubmissionFilter; page: number; pageSize: number }>) => owner.query(tasks.submissions, { id, ...everySubmission, ...args });
    const names = async (args: Parameters<typeof list>[0]) => (await list(args)).rows.map((row) => row.name);

    const all = await list({});
    expect(all).toMatchObject({ total: 3, submitted: 3, late: 0, counts: { all: 3, waiting: 3, reviewed: 0, revision: 0 } });
    expect(all.rows.map((row) => row.name)).toEqual(["third", "other", "member"]);
    const [, sent, first] = all.rows;
    await owner.mutation(tasks.review, { submissionId: first.id, submissionRevision: 1, score: 90, feedback: "Rapi." });
    await owner.mutation(tasks.requestRevision, { submissionId: sent.id, submissionRevision: 1, note: "Tambahkan README." });
    expect((await list({})).counts).toEqual({ all: 3, waiting: 1, reviewed: 1, revision: 1 });
    expect(await names({ review: "waiting" })).toEqual(["third"]);
    expect(await names({ review: "reviewed" })).toEqual(["member"]);
    expect(await names({ review: "revision" })).toEqual(["other"]);

    // A submission changed after its review waits for a new one; a resubmitted revision does too.
    setSystemTime(Date.now() + hour);
    await member.mutation(tasks.submit, { assignmentId: id, revision: 1, answer: "Versi 2", fileIds: [] });
    await other.mutation(tasks.submit, { assignmentId: id, revision: 1, answer: "Dengan README", fileIds: [] });
    expect(await list({ review: "waiting" })).toMatchObject({ total: 3, counts: { waiting: 3, reviewed: 0, revision: 0 } });

    expect(await list({ search: "other" })).toMatchObject({ total: 1, rows: [{ name: "other" }], counts: { all: 1, waiting: 1 } });
    expect(await list({ search: "tidak ada" })).toMatchObject({ total: 0, rows: [], counts: { all: 0 }, submitted: 3 });
    expect(await list({ pageSize: 1, page: 2 })).toMatchObject({ total: 3, page: 2, pageCount: 3, rows: [expect.anything()] });
    expect(await list({ pageSize: 1, page: 9 })).toMatchObject({ page: 3 });
    await expect(member.query(tasks.submissions, { id, ...everySubmission })).rejects.toThrow("hanya untuk pemegang izin");
  });
});

const everyMissing = { page: 1, pageSize: 100 };
describe("assignment audience", () => {
  async function tag(t: ApiTest, user: Account, memberType: "core" | "bod") {
    await t.run((tx) => tx.update(memberProfiles).set({ memberType }).where(eq(memberProfiles.ownerId, user.id)));
  }
  async function groups() {
    const { t, owner, member, other } = await world();
    const core = await account(t, "core@example.com");
    await tag(t, core, "core");
    await tag(t, other, "bod");
    return { t, owner, member, core, bod: other };
  }

  it("gives new assignments to Members by default and refuses an empty audience", async () => {
    const { t, owner, member, core } = await groups();
    const id = await owner.mutation(tasks.create, { values: values(), publish: true });
    expect((await t.run(async (tx) => (await tx.select().from(assignments).where(eq(assignments.id, id)))[0]))?.audience).toEqual(["member"]);
    expect(await member.query(tasks.list, {})).toHaveLength(1);
    expect(await core.query(tasks.list, {})).toEqual([]);
    await expect(owner.mutation(tasks.create, { values: { ...values(), audience: [] }, publish: true })).rejects.toThrow("Lengkapi");
  });

  it("shows and accepts a Core Team assignment for the core team only", async () => {
    const { owner, member, core, bod } = await groups();
    const id = await owner.mutation(tasks.create, { values: { ...values(), audience: ["core"] }, publish: true });
    for (const outsider of [member, bod]) {
      expect(await outsider.query(tasks.list, {})).toEqual([]);
      expect(await outsider.query(tasks.get, { id })).toBeNull();
      await expect(outsider.mutation(tasks.generateUploadUrl, { assignmentId: id, size: 512, contentType: "application/pdf" })).rejects.toThrow("tidak ditemukan");
      await expect(outsider.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "Coba", fileIds: [] })).rejects.toThrow("tidak ditemukan");
      const open = await owner.mutation(tasks.create, { values: { ...values(), audience: ["member", "bod"] }, publish: true });
      const storageId = await upload(outsider, open);
      await owner.mutation(tasks.remove, { id: open, revision: 0 });
      expect(await outsider.action(tasks.attachFile, { assignmentId: id, storageId, name: "a.pdf" })).toEqual({ error: expect.stringContaining("tidak ditemukan") });
    }
    expect(await core.query(tasks.list, {})).toHaveLength(1);
    expect((await core.query(tasks.get, { id }))?.assignment.id).toBe(id);
    await attach(core, id);
    await core.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "Selesai", fileIds: [] });
    // Staff see every assignment whatever its audience.
    expect((await owner.query(tasks.get, { id }))?.canManage).toBe(true);
    expect(await owner.query(tasks.missing, { id, ...everyMissing })).toMatchObject({ active: 1, submitted: 1, rows: [] });
  });

  it("treats BoD as its own group and all three groups as everyone", async () => {
    const { owner, member, core, bod } = await groups();
    const coreOnly = await owner.mutation(tasks.create, { values: { ...values(), audience: ["core"] }, publish: true });
    const board = await owner.mutation(tasks.create, { values: { ...values(), title: "Rapat BoD", audience: ["bod"] }, publish: true });
    const everyone = await owner.mutation(tasks.create, { values: { ...values(), title: "Semua", audience: ["bod", "member", "core"] }, publish: true });
    expect((await bod.query(tasks.list, {})).map((item) => item.id).sort()).toEqual([board, everyone].sort());
    expect((await core.query(tasks.list, {})).map((item) => item.id).sort()).toEqual([coreOnly, everyone].sort());
    expect((await member.query(tasks.list, {})).map((item) => item.id)).toEqual([everyone]);
    const all = await owner.query(tasks.missing, { id: everyone, ...everyMissing });
    expect(all.active).toBe(3);
    expect((await owner.query(tasks.get, { id: everyone }))?.assignment.audience).toEqual(["member", "core", "bod"]);
  });

  it("reads assignments from before audiences as Core Team only, and old tabs keep that on edit", async () => {
    const { t, owner, member, core } = await groups();
    const id = await owner.mutation(tasks.create, { values: values(), publish: true });
    await t.run((tx) => tx.update(assignments).set({ audience: null }).where(eq(assignments.id, id)));
    expect(await member.query(tasks.get, { id })).toBeNull();
    expect(await core.query(tasks.list, {})).toHaveLength(1);
    expect(await owner.query(tasks.missing, { id, ...everyMissing })).toMatchObject({ active: 1, rows: [{ name: "core" }] });
    await owner.mutation(tasks.update, { id, revision: 0, values: values() });
    expect((await t.run(async (tx) => (await tx.select().from(assignments).where(eq(assignments.id, id)))[0]))?.audience).toEqual(["core"]);
    expect(await member.query(tasks.list, {})).toEqual([]);
  });

  it("hides an assignment from members dropped from its audience and keeps their submission for staff", async () => {
    const { owner, member, core } = await groups();
    const id = await owner.mutation(tasks.create, { values: { ...values(), audience: ["member", "core"] }, publish: true });
    await member.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "Sudah", fileIds: [] });
    await owner.mutation(tasks.update, { id, revision: 0, values: { ...values(), audience: ["core"] } });
    expect(await member.query(tasks.list, {})).toEqual([]);
    expect(await member.query(tasks.get, { id })).toBeNull();
    await expect(member.mutation(tasks.submit, { assignmentId: id, revision: 1, answer: "Lagi", fileIds: [] })).rejects.toThrow("tidak ditemukan");
    expect((await owner.query(tasks.submissions, { id, ...everySubmission })).rows.map((row) => row.answer)).toEqual(["Sudah"]);
    expect(await owner.query(tasks.missing, { id, ...everyMissing })).toMatchObject({ active: 1, submitted: 0, rows: [{ name: "core" }] });
    expect(await core.query(tasks.list, {})).toHaveLength(1);
  });
});

describe("who has not submitted, a page at a time (#685)", () => {
  it("lists active members who have not submitted, leaving out staff and deactivated accounts", async () => {
    const { t, owner, member } = await world(); // `other` from world() is the one who never submits
    const idle = await account(t, "idle@example.com");
    const admin = await account(t, "admin@example.com");
    await giveRole(t, owner, admin.id, "admin");
    await owner.mutation(setActive, { ownerId: idle.id, active: false });
    const id = await owner.mutation(tasks.create, { values: values(), publish: true });
    await expect(member.query(tasks.missing, { id, ...everyMissing })).rejects.toThrow("hanya untuk pemegang izin");
    expect(await owner.query(tasks.missing, { id, ...everyMissing })).toMatchObject({ active: 2, submitted: 0 });
    await member.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "Selesai", fileIds: [] });
    const result = await admin.query(tasks.missing, { id, ...everyMissing });
    expect(result).toMatchObject({ active: 2, submitted: 1 });
    expect(result.rows.map((row) => [row.name, row.email, row.campus])).toEqual([["other", "other@example.com", "IPB University"]]);
  });

  it("pages the list by name with the page's emails, and gives the whole list to copy", async () => {
    const { t, owner, member, other } = await world();
    const third = await account(t, "third@example.com");
    const reviewer = await account(t, "reviewer@example.com");
    const id = await owner.mutation(tasks.create, { values: values(), publish: true });
    await owner.mutation(tasks.setReviewer, { id, ownerId: reviewer.id, reviewer: true });
    // The owner and the task's reviewer are not expected to submit; the rest come by name.
    expect(await owner.query(tasks.missing, { id, page: 2, pageSize: 2 })).toMatchObject({
      active: 3, submitted: 0, total: 3, page: 2, pageCount: 2, rows: [{ key: third.id, name: "third", email: "third@example.com", unclaimed: false }],
    });
    expect(await owner.query(tasks.missing, { id, page: 9, pageSize: 2 })).toMatchObject({ page: 2 });
    await member.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "Selesai", fileIds: [] });
    expect(await owner.query(tasks.missingContacts, { id })).toEqual([{ name: "other", email: "other@example.com" }, { name: "third", email: "third@example.com" }]);
    // A reviewer gets names only.
    expect((await reviewer.query(tasks.missing, { id, ...everyMissing })).rows.map((row) => [row.name, row.email])).toEqual([["other", ""], ["third", ""]]);
    expect(await reviewer.query(tasks.missingContacts, { id })).toEqual([{ name: "other", email: "" }, { name: "third", email: "" }]);
    await expect(other.query(tasks.missingContacts, { id })).rejects.toThrow("hanya untuk pemegang izin");
  });

  it("keeps flag tasks out of hand grading, review queues and the missing list", async () => {
    const { t, owner, member, other } = await world();
    const open = await owner.mutation(tasks.create, { values: values(), publish: true });
    const id = await owner.mutation(tasks.create, { values: { ...values(), flag: { flag: "GDGOC{flag}", maxPoints: "100", minPoints: "20", decrement: "10" } }, publish: true });
    await expect(member.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "flag", fileIds: [] })).rejects.toThrow("dijawab dengan flag");
    await expect(upload(member, id)).rejects.toThrow("dijawab dengan flag");
    const storageId = await upload(member, open);
    expect(await member.action(tasks.attachFile, { assignmentId: id, storageId, name: "flag.pdf" })).toEqual({ error: expect.stringContaining("dijawab dengan flag") });
    await expect(owner.mutation(tasks.setReviewer, { id, ownerId: other.id, reviewer: true })).rejects.toThrow("tidak memakai penilai");
    await t.run((tx) => tx.update(assignments).set({ reviewers: [other.id] }).where(eq(assignments.id, id)));
    expect(await other.query(tasks.reviewing, {})).toEqual([]);
    await expect(other.query(tasks.submissions, { id, ...everySubmission })).rejects.toThrow("hanya untuk pemegang izin");
    expect(await owner.query(tasks.missing, { id, ...everyMissing })).toMatchObject({ active: 0, submitted: 0, total: 0, rows: [] });
  });
});
