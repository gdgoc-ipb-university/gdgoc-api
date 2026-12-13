// From convex/assignments.test.ts and convex/flags.test.ts.
import { authSession } from "../../db/schema/auth";
import { afterEach, setSystemTime, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { fromJakartaInput, toJakartaInput } from "../../../packages/shared/src/lib/assignment";
import { assignmentSubmissions } from "../../db/schema/programs";
import { setActive } from "../dashboard/manage";
import type { Permission } from "../../../packages/shared/src/lib/permissions";
import { roles, roleAssignments } from "../../db/schema/members";
import { account } from "../../../test/accounts";
import { type ApiTest, apiTest } from "../../../test/api";
import { assignmentFlags, assignmentSlugs, assignments, flagAttempts, flagSolves } from "../../db/schema/programs";
import * as tasks from "./assignments";
import { seedCatalyst } from "./cohorts";

let current: ApiTest;
afterEach(async () => { setSystemTime(); await current?.database.drop(); });

async function world() {
  const t = current = await apiTest({ APPRECIATION_ADMIN_EMAILS: "owner@example.com" }, { queue: true });
  const owner = await account(t, "owner@example.com");
  const member = await account(t, "member@example.com");
  const other = await account(t, "other@example.com");
  return { t, owner, member, other };
}

const hour = 3600000;
const values = (dueAt = Date.now() + 48 * hour) => ({ title: "Bangun landing page", description: "Buat landing page responsif untuk komunitas.", dueAt: toJakartaInput(dueAt) });
const stored = (t: ApiTest, id: string) => t.run(async (tx) => (await tx.select().from(assignments).where(eq(assignments.id, id)))[0]);

describe("assignment editor", () => {
  it("lets only admins create, edit, and publish; members never see drafts", async () => {
    const { owner, member } = await world();
    await expect(member.mutation(tasks.create, { values: values(), publish: true })).rejects.toThrow("hanya untuk pemegang izin");
    await expect(owner.mutation(tasks.create, { values: { ...values(), title: " " }, publish: true })).rejects.toThrow("Lengkapi");
    const id = await owner.mutation(tasks.create, { values: values(), publish: false });
    expect(await member.query(tasks.list, {})).toEqual([]);
    expect(await member.query(tasks.get, { id })).toBeNull();
    expect(await member.query(tasks.get, { id: "not-an-id" })).toBeNull();

    await owner.mutation(tasks.update, { id, revision: 0, values: { ...values(), title: "Landing page komunitas" } });
    await expect(owner.mutation(tasks.update, { id, revision: 0, values: { ...values(), title: "Versi lama" } })).rejects.toThrow("berubah");
    await owner.mutation(tasks.setStatus, { id, revision: 1, status: "published" });
    const [listed] = await member.query(tasks.list, {});
    expect(listed).toMatchObject({ title: "Landing page komunitas", status: "published", submittedAt: null });
    expect((await member.query(tasks.get, { id }))?.canManage).toBe(false);
    await expect(member.mutation(tasks.setStatus, { id, revision: 2, status: "closed" })).rejects.toThrow("hanya untuk pemegang izin");
  });

  it("opens a renamed assignment by current slug, previous slug or legacy ID", async () => {
    const { owner, member } = await world();
    const id = await owner.mutation(tasks.create, { values: values(), publish: true });
    await owner.mutation(tasks.update, { id, revision: 0, values: { ...values(), slug: "Landing komunitas" } });
    for (const name of ["landing-komunitas", "bangun-landing-page", id]) {
      expect((await member.query(tasks.get, { id: name }))?.assignment).toMatchObject({ id, slug: "landing-komunitas" });
    }
  });

  it("orders undated assignments last in both tabs and only shows matching audiences", async () => {
    const { owner, member } = await world();
    const make = (title: string, noDue: boolean, due: number) => owner.mutation(tasks.create, { values: { ...values(due), noDue, title }, publish: true });
    const due = Date.now() + 48 * hour;
    const none = await make("No deadline", true, due);
    const later = await make("Later", false, due + 48 * hour);
    const sooner = await make("Sooner", false, due);
    const hidden = await owner.mutation(tasks.create, { values: { ...values(), audience: ["core"] }, publish: true });
    expect(await member.query(tasks.get, { id: hidden })).toBeNull();
    const current = () => member.query(tasks.list, {});
    expect((await current()).map((row) => row.id)).toEqual([sooner, later, none]);
    for (const id of [sooner, later, none]) await owner.mutation(tasks.setStatus, { id, revision: 0, status: "closed" });
    expect((await current()).map((row) => row.id)).toEqual([later, sooner, none]);
    const result = await member.query(tasks.mine, { status: "closed", page: 2, pageSize: 2 });
    expect(result).toMatchObject({ counts: { closed: 3, published: 0 }, total: 3, rows: [{ id: none, dueAt: null }] });
  });
  it("accepts only staff, validates input and rejects edits from an old revision", async () => {
    const { t, owner, member } = await world();
    await expect(member.mutation(tasks.create, { values: values(), publish: true })).rejects.toThrow("hanya untuk pemegang izin");
    await expect(owner.mutation(tasks.create, { values: { ...values(), title: " " }, publish: true })).rejects.toThrow("Lengkapi");
    const id = await owner.mutation(tasks.create, { values: values(), publish: false });
    const change = { ...values(), title: "Landing page komunitas", rubric: [{ name: "Isi", max: "100" }] };
    await owner.mutation(tasks.update, { id, revision: 0, values: change });
    await owner.mutation(tasks.update, { id, revision: 0, values: change });
    await expect(owner.mutation(tasks.update, { id, revision: 0, values: { ...values(), title: "Versi lama" } })).rejects.toThrow("berubah");
    await owner.mutation(tasks.setStatus, { id, revision: 1, status: "published" });
    expect(await stored(t, id)).toMatchObject({ title: change.title, status: "published", revision: 2 });
    await expect(member.mutation(tasks.setStatus, { id, revision: 2, status: "closed" })).rejects.toThrow("hanya untuk pemegang izin");
  });

  it("checks the chosen program and roles and clears the deadline and target on request", async () => {
    const { t, owner } = await world();
    const cohortId = await t.mutation(seedCatalyst, {});
    const content = { ...values(), cohortId, cohortRoles: ["hacker"] };
    await expect(owner.mutation(tasks.create, { values: { ...content, cohortId: "unknown" }, publish: true })).rejects.toThrow("Program tidak ditemukan");
    await expect(owner.mutation(tasks.create, { values: { ...content, cohortRoles: ["unknown"] }, publish: true })).rejects.toThrow("tidak ada");
    const id = await owner.mutation(tasks.create, { values: content, publish: true });
    expect(await stored(t, id)).toMatchObject({ cohortId, cohortRoles: ["hacker"], dueAt: expect.any(Number) });
    await owner.mutation(tasks.update, { id, revision: 0, values: { ...values(), cohortId: null, noDue: true } });
    expect(await stored(t, id)).toMatchObject({ cohortId: null, cohortRoles: null, dueAt: null });
  });

  it("retains every claimed slug through edits and releases them on removal", async () => {
    const { t, owner, member } = await world();
    const first = await owner.mutation(tasks.create, { values: values(), publish: true });
    const second = await owner.mutation(tasks.create, { values: values(), publish: true });
    expect((await stored(t, second)).slug).toBe("bangun-landing-page-2");
    expect(await owner.query(tasks.slugPreview, { slug: "Baru" })).toBe("baru-2");
    expect(await owner.query(tasks.slugPreview, { slug: "Bangun Landing Page" })).toBe("bangun-landing-page-3");
    expect(await owner.query(tasks.slugPreview, { slug: "bangun-landing-page", id: first })).toBe("bangun-landing-page");
    await expect(member.query(tasks.slugPreview, { slug: "x" })).rejects.toThrow("hanya untuk pemegang izin");
    expect(await owner.mutation(tasks.update, { id: first, revision: 0, values: { ...values(), slug: "Landing komunitas" } })).toBe("landing-komunitas");
    expect(await owner.query(tasks.slugPreview, { slug: "bangun-landing-page", id: second })).toBe("bangun-landing-page-2");
    expect(await owner.query(tasks.slugPreview, { slug: "bangun-landing-page" })).toBe("bangun-landing-page-3");
    expect(await owner.mutation(tasks.update, { id: first, revision: 1, values: { ...values(), title: "Judul baru" } })).toBe("landing-komunitas");
    expect((await stored(t, first)).slug).toBe("landing-komunitas");
    expect(await t.run((tx) => tx.select().from(assignmentSlugs).where(eq(assignmentSlugs.assignmentId, first)))).toHaveLength(2);
    await owner.mutation(tasks.remove, { id: first, revision: 2 });
    expect(await owner.query(tasks.slugPreview, { slug: "Bangun Landing Page" })).toBe("bangun-landing-page");
  });
});

describe("rich instructions (#288)", () => {
  const text = (value: string, marks?: unknown[]) => ({ type: "text", text: value, ...(marks ? { marks } : {}) });
  const doc = (...content: unknown[]) => JSON.stringify({ type: "doc", content });
  const fieldError = (text: string) => ({ fields: { description: expect.stringContaining(text) } });

  it("stores the sanitized document with its plain text, and a tab from before the editor clears it", async () => {
    const { t, owner, member } = await world();
    const row = (id: string) => stored(t, id);
    const sent = doc(
      { type: "heading", attrs: { level: 2, id: "langkah" }, content: [text("Langkah")] },
      { type: "paragraph", content: [text("Gabung Discord", [{ type: "link", attrs: { href: "https://discord.gg/contoh", target: "_blank" } }])] },
    );
    const id = await owner.mutation(tasks.create, { values: { ...values(), description: "diabaikan", descriptionDoc: sent }, publish: true });
    const saved = await row(id);
    expect((await member.query(tasks.get, { id }))?.assignment.descriptionDoc).toBe(saved?.descriptionDoc);
    expect((await member.query(tasks.list, {})).find((item) => item.id === id)?.summary).toBe("Langkah\nGabung Discord");
    expect(saved?.description).toBe("Langkah\nGabung Discord");
    expect(JSON.parse(saved!.descriptionDoc!)).toEqual({ type: "doc", content: [
      { type: "heading", attrs: { level: 2 }, content: [text("Langkah")] },
      { type: "paragraph", content: [text("Gabung Discord", [{ type: "link", attrs: { href: "https://discord.gg/contoh" } }])] },
    ] });
    // Members get the document with the task; the list's summary stays plain text.

    const edit = { ...values(), descriptionDoc: doc({ type: "paragraph", content: [text("Versi baru")] }) };
    await owner.mutation(tasks.update, { id, revision: 0, values: edit });
    // A retry of an acknowledged save is not a conflict.
    await owner.mutation(tasks.update, { id, revision: 0, values: edit });
    expect(await row(id)).toMatchObject({ description: "Versi baru", revision: 1 });
    await owner.mutation(tasks.update, { id, revision: 1, values: values() });
    expect(await row(id)).toMatchObject({ descriptionDoc: null });
    expect((await row(id))?.description).toBe(values().description);
  });

  it("counts the limit as the editor does, and refuses empty or unknown documents", async () => {
    const { t, owner } = await world();
    // 1,500 paragraphs of four characters: 6,000 for the editor, though the plain-text copy adds 1,499 line breaks.
    const paragraphs = (count: number) => Array.from({ length: count }, () => ({ type: "paragraph", content: [text("abcd")] }));
    const full = await owner.mutation(tasks.create, { values: { ...values(), descriptionDoc: doc(...paragraphs(1500)) }, publish: false });
    expect((await stored(t, full))?.description).toHaveLength(7499);
    const over = doc(...paragraphs(1500), { type: "paragraph", content: [text("x")] });
    await expect(owner.mutation(tasks.create, { values: { ...values(), descriptionDoc: over }, publish: false })).rejects.toMatchObject(fieldError("6000"));
    await expect(owner.mutation(tasks.create, { values: { ...values(), descriptionDoc: doc({ type: "paragraph" }, { type: "horizontalRule" }) }, publish: false }))
      .rejects.toMatchObject(fieldError("Jelaskan"));
    await expect(owner.mutation(tasks.create, { values: { ...values(), descriptionDoc: doc({ type: "image", attrs: { src: "https://x" } }) }, publish: false }))
      .rejects.toMatchObject(fieldError("Format instruksi"));
  });
});

const FLAG = "GDGOC{join-discord-2026}";
const points = { maxPoints: "100", minPoints: "20", decrement: "10" };
const task = (extra: object = {}, dueAt = Date.now() + 48 * hour) => ({
  title: "Join Discord", description: "Flag-nya ada di kanal #pengumuman.", dueAt: toJakartaInput(dueAt), audience: ["member" as const], flag: { flag: ` ${FLAG} `, ...points }, ...extra,
});

const solve = (member: Awaited<ReturnType<typeof account>>, assignmentId: string, flag = FLAG) => member.mutation(tasks.submitFlag, { assignmentId, flag });

describe("Challenge editor", () => {
  async function challenge() {
    const { t, owner, member: a, other: b } = await world();
    const id = await owner.mutation(tasks.create, { values: task(), publish: true });
    return { t, owner, a, b, id };
  }

  it("checks the points and the flag, and keeps the flag off the assignment row", async () => {
    const { t, owner, id } = await challenge();
    for (const flag of [{ ...points, flag: "  " }, { ...points, maxPoints: "10", minPoints: "20" }, { ...points, decrement: "-1" }, { ...points, maxPoints: "99.5" }, { ...points, minPoints: "" }]) {
      await expect(owner.mutation(tasks.create, { values: task({ flag: { flag: FLAG, ...flag } }), publish: false })).rejects.toThrow("Lengkapi isian flag");
    }
    const row = await stored(t, id);
    expect(row).toMatchObject({ kind: "flag", maxPoints: 100, minPoints: 20, decrement: 10 });
    expect([row?.maxScore, row?.rubric]).toEqual([null, null]);
    expect(JSON.stringify(row)).not.toContain(FLAG);
    expect((await owner.query(tasks.get, { id }))?.flag).toBe(FLAG);
    expect((await t.run((tx) => tx.select().from(assignmentFlags).where(eq(assignmentFlags.assignmentId, id))))[0].flag).toBe(FLAG);

    // A tab that sends no flag keeps it; a new flag and points apply from then on. The kind never changes.
    await owner.mutation(tasks.update, { id, revision: 0, values: { ...task(), flag: undefined, title: "Gabung Discord" } });
    expect((await t.run((tx) => tx.select().from(assignmentFlags).where(eq(assignmentFlags.assignmentId, id))))[0].flag).toBe(FLAG);
    await owner.mutation(tasks.update, { id, revision: 1, values: task({ flag: { flag: "GDGOC{baru}", maxPoints: "50", minPoints: "50", decrement: "0" } }) });
    expect(await stored(t, id)).toMatchObject({ maxPoints: 50, minPoints: 50, decrement: 0, revision: 2 });
    expect((await t.run((tx) => tx.select().from(assignmentFlags).where(eq(assignmentFlags.assignmentId, id))))[0].flag).toBe("GDGOC{baru}");
    const hand = await owner.mutation(tasks.create, { values: task({ flag: undefined }), publish: false });
    await expect(owner.mutation(tasks.update, { id: hand, revision: 0, values: task() })).rejects.toThrow("tidak bisa diubah");
  });

  it("can't go back to draft or be deleted once solved, and deleting an unsolved one removes its flag rows", async () => {
    const { t, owner, a, id } = await challenge();
    const unsolved = await owner.mutation(tasks.create, { values: task(), publish: true });
    await solve(a, unsolved, "salah");
    await owner.mutation(tasks.remove, { id: unsolved, revision: 0 });
    expect(await t.run(async (ctx) => [...await ctx.select().from(assignmentFlags), ...await ctx.select().from(flagAttempts)].filter((row) => row.assignmentId === unsolved))).toEqual([]);
    await solve(a, id);
    await expect(owner.mutation(tasks.setStatus, { id, revision: 0, status: "draft" })).rejects.toThrow("sudah dipecahkan");
    await expect(owner.mutation(tasks.remove, { id, revision: 0 })).rejects.toThrow("sudah dipecahkan");
  });
});

it("locks a solver's points, down to the floor, even after editing the task", async () => {
  const { t, owner, member: a, other: b } = await world();
  const c = await account(t, "c@example.com"), d = await account(t, "d@example.com");
  const id = await owner.mutation(tasks.create, { values: task({ flag: { ...points, flag: FLAG, decrement: "30" } }), publish: true });
  const results = [];
  for (const member of [a, b, c, d]) results.push(await solve(member, id));
  expect(results.map((result) => result.ok && [result.place, result.points])).toEqual([[1, 100], [2, 70], [3, 40], [4, 20]]);
  await owner.mutation(tasks.update, { id, revision: 0, values: task({ flag: { ...points, flag: FLAG, maxPoints: "500" } }) });
  expect((await t.run((tx) => tx.select().from(flagSolves).orderBy(flagSolves.place))).map((row) => row.points)).toEqual([100, 70, 40, 20]);
});

async function holder(t: ApiTest, email: string, name: string, permissions: Permission[]) {
  const user = await account(t, email, { name });
  const id = crypto.randomUUID();
  await t.run(async (tx) => {
    await tx.insert(roles).values({ id, name, description: "", permissions, updatedAt: 1, updatedBy: "test" });
    await tx.insert(roleAssignments).values({ ownerId: user.id, roleId: id, assignedBy: "test", assignedAt: 1 });
  });
  return user;
}
describe("assignment reviewers", () => {
  it("offers a task's reviewers from active members who cannot review it yet, with the campus for those who see it", async () => {
    const { t, owner } = await world();
    const admin = await holder(t, "admin@example.com", "Admin", ["assignments.manage", "members.view"]);
    const manager = await holder(t, "manager@example.com", "Manager", ["assignments.manage"]);
    const free = await account(t, "putri@example.com", { name: "Rania Putri" });
    const reviewer = await account(t, "penilai@example.com", { name: "Rania Penilai" });
    await holder(t, "grader@example.com", "Rania Grader", ["assignments.review"]);
    const id = await owner.mutation(tasks.create, { values: { title: "Tugas", description: "Kerjakan.", dueAt: values().dueAt }, publish: true });
    await owner.mutation(tasks.setReviewer, { id, ownerId: reviewer.id, reviewer: true });

    expect((await free.query(tasks.get, { id }))?.assignment.reviewers).toBeNull();
    expect((await owner.query(tasks.get, { id }))?.assignment.reviewers).toEqual([reviewer.id]);
    expect(await admin.query(tasks.reviewerOptions, { id, search: "Rania" })).toEqual([{ ownerId: free.id, name: "Rania Putri", campus: "IPB University" }]);
    expect(await manager.query(tasks.reviewerOptions, { id, search: " rania " })).toEqual([{ ownerId: free.id, name: "Rania Putri", campus: null }]);
    expect(await admin.query(tasks.reviewerOptions, { id, search: "R" })).toEqual([]);
    // Each one offered is accepted.
    await manager.mutation(tasks.setReviewer, { id, ownerId: free.id, reviewer: true });
    expect(await admin.query(tasks.reviewerOptions, { id, search: "Rania" })).toEqual([]);

    const flag = await owner.mutation(tasks.create, { values: { title: "Flag", description: "Cari.", dueAt: values().dueAt, audience: ["member"], flag: { flag: "GDGOC{flag}", maxPoints: "100", minPoints: "20", decrement: "10" } }, publish: true });
    expect(await admin.query(tasks.reviewerOptions, { id: flag, search: "Rania" })).toEqual([]);
  });

});

describe("Kelola tugas a page at a time (#685)", () => {
  it("counts each status after the search, matches the title or slug, and pages", async () => {
    const { owner, member } = await world();
    const landing = await owner.mutation(tasks.create, { values: values(), publish: true });
    const poster = await owner.mutation(tasks.create, { values: { ...values(), title: "Desain poster acara" }, publish: true });
    await owner.mutation(tasks.setStatus, { id: poster, revision: 0, status: "closed" });
    const draft = await owner.mutation(tasks.create, { values: { ...values(), title: "Wawancara pengguna", slug: "riset-ux" }, publish: false });
    const list = (args: { search?: string; status?: "all" | "draft" | "published" | "closed"; page?: number; pageSize?: number }) =>
      owner.query(tasks.staffList, { search: "", status: "all", page: 1, pageSize: 25, ...args });

    const recent = (cursor: string | null) => owner.query(tasks.adminList, { paginationOpts: { numItems: 2, cursor } });
    const first = await recent(null);
    const second = await recent(first.continueCursor);
    expect(first.isDone).toBe(false);
    expect(second.isDone).toBe(true);
    expect(new Set([...first.page, ...second.page].map((row) => row.id))).toEqual(new Set([landing, poster, draft]));
    await expect(recent("invalid")).rejects.toThrow("Halaman");
    const all = await list({});
    expect(all).toMatchObject({ total: 3, counts: { all: 3, draft: 1, published: 1, closed: 1 } });
    expect(new Set(all.rows.map((row) => row.id))).toEqual(new Set([landing, poster, draft]));
    // Rows carry the start of the instructions, not the whole task.
    expect(all.rows[0]).toMatchObject({ summary: "Buat landing page responsif untuk komunitas.", submissionCount: 0 });
    expect(all.rows[0]).not.toHaveProperty("description");
    expect(all.rows[0]).not.toHaveProperty("descriptionDoc");

    expect((await list({ status: "closed" })).rows.map((row) => row.id)).toEqual([poster]);
    expect(await list({ search: "POSTER" })).toMatchObject({ rows: [{ id: poster }], counts: { all: 1, draft: 0, published: 0, closed: 1 } });
    expect((await list({ search: "riset" })).rows.map((row) => row.id)).toEqual([draft]);
    expect(await list({ search: "poster", status: "draft" })).toMatchObject({ rows: [], total: 0, counts: { all: 1, closed: 1 } });
    expect(await list({ pageSize: 1, page: 2 })).toMatchObject({ total: 3, page: 2, pageCount: 3, rows: [expect.anything()] });
    expect(await list({ pageSize: 1, page: 9 })).toMatchObject({ page: 3 });
    await expect(member.query(tasks.staffList, { search: "", status: "all", page: 1, pageSize: 25 })).rejects.toThrow("hanya untuk pemegang izin");
  });
});

describe("a member's Tugas a page at a time (#787)", () => {
  it("pages the open tasks soonest first and the closed ones latest first, with the member's own submissions and solves", async () => {
    const { t, owner, member } = await world();
    const now = Date.now();
    const task = (title: string, status: "draft" | "published" | "closed", dueAt: number | undefined, extra: { audience?: ("member" | "core")[]; kind?: "flag" } = {}) =>
      t.run(async (tx) => (await tx.insert(assignments).values({ title, description: `Instruksi ${title}`, dueAt, status, revision: 0, createdBy: owner.id, createdAt: now, updatedAt: now, audience: ["member"], ...extra }).returning())[0].id);
    const open: string[] = [];
    for (let index = 1; index <= 12; index++) open.push(await task(`Buka ${index}`, "published", now + index * hour));
    await task("Kapan saja", "published", undefined);
    const flag = await task("Cari flag", "published", now + 100 * hour, { kind: "flag" });
    const closed: string[] = [];
    for (let index = 1; index <= 7; index++) closed.push(await task(`Tutup ${index}`, "closed", now - index * hour));
    await task("Masih draft", "draft", now + hour);
    await task("Khusus Core Team", "published", now + hour, { audience: ["core"] });
    await t.run(async (tx) => {
      await tx.insert(assignmentSubmissions).values({ assignmentId: open[1], ownerId: member.id, answer: "Selesai", revision: 1, submittedAt: now, score: 80, reviewedAt: now + 1 });
      await tx.insert(assignmentSubmissions).values({ assignmentId: closed[6], ownerId: member.id, answer: "Telat", revision: 1, submittedAt: now - 6 * hour });
      await tx.insert(flagSolves).values({ assignmentId: flag, ownerId: member.id, points: 300, place: 1, solvedAt: now - 5 });
    });
    const read = (args: { status: "published" | "closed"; page?: number; pageSize?: number }) => member.query(tasks.mine, { page: 1, pageSize: 5, ...args });

    const first = await read({ status: "published" });
    expect(first).toMatchObject({ counts: { published: 14, closed: 7 }, total: 14, page: 1, pageSize: 5, pageCount: 3 });
    expect(first.rows.map((row) => row.title)).toEqual(["Buka 1", "Buka 2", "Buka 3", "Buka 4", "Buka 5"]);
    expect(first.rows[1]).toMatchObject({ submittedAt: now, score: 80, reviewedAt: now + 1, stale: false, summary: "Instruksi Buka 2" });
    expect(first.rows[0]).toMatchObject({ submittedAt: null, score: null });
    // Past the end comes back to the last page; tasks without a deadline come last.
    const last = await read({ status: "published", page: 9 });
    expect(last).toMatchObject({ page: 3, pageCount: 3 });
    expect(last.rows.map((row) => [row.title, row.points, row.submittedAt])).toEqual([["Buka 11", null, null], ["Buka 12", null, null], ["Cari flag", 300, now - 5], ["Kapan saja", null, null]]);
    expect((await read({ status: "published", pageSize: 500 })).pageSize).toBe(100);

    const ended = await read({ status: "closed", page: 2 });
    expect(ended).toMatchObject({ total: 7, page: 2, pageCount: 2 });
    expect(ended.rows.map((row) => [row.title, row.status, row.submittedAt])).toEqual([["Tutup 6", "closed", null], ["Tutup 7", "closed", now - 6 * hour]]);

    // Only members who finished onboarding and are active.
    await expect(t.query(tasks.mine, { status: "published", page: 1, pageSize: 5 })).rejects.toThrow();
    await owner.mutation(setActive, { ownerId: member.id, active: false });
    await expect(read({ status: "published" })).rejects.toThrow("dinonaktifkan");
  });
});

describe("assignment counts and deadlines", () => {
  it("saves either kind without one, and an edit turns it off and back on", async () => {
    const { t, owner } = await world();
    const row = (id: string) => stored(t, id);
    const graded = await owner.mutation(tasks.create, { values: { ...values(), dueAt: "", noDue: true }, publish: true });
    expect(await row(graded)).toMatchObject({ dueAt: null });
    const flag = { flag: "GDGOC{kapan-saja}", maxPoints: "100", minPoints: "20", decrement: "10" };
    const flagTask = await owner.mutation(tasks.create, { values: { ...values(), noDue: true, flag }, publish: true });
    expect(await row(flagTask)).toMatchObject({ kind: "flag" });
    expect(await row(flagTask)).toMatchObject({ dueAt: null });

    const id = await owner.mutation(tasks.create, { values: values(), publish: true });
    const off = { ...values(), noDue: true };
    await owner.mutation(tasks.update, { id, revision: 0, values: off });
    expect(await row(id)).toMatchObject({ dueAt: null });
    // A retry of that save is not a conflict.
    await owner.mutation(tasks.update, { id, revision: 0, values: off });
    const due = toJakartaInput(Date.now() + 72 * hour);
    await owner.mutation(tasks.update, { id, revision: 1, values: { ...values(), dueAt: due } });
    expect((await row(id))?.dueAt).toBe(fromJakartaInput(due));
    // A tab from before the option sends no `noDue`, so it still needs a date.
    await expect(owner.mutation(tasks.update, { id, revision: 2, values: { ...values(), dueAt: "" } })).rejects.toThrow("Lengkapi");
  });

  it("keeps undated work on time and accepts flags until explicit close", async () => {
    const { t, owner, member, other } = await world();
    const input = { ...values(), noDue: true };
    const id = await owner.mutation(tasks.create, { values: input, publish: true });
    const flag = { flag: "GDGOC{kapan-saja}", maxPoints: "100", minPoints: "20", decrement: "10" };
    const puzzle = await owner.mutation(tasks.create, { values: { ...input, flag }, publish: true });
    await t.run((tx) => tx.update(authSession).set({ expiresAt: new Date(Date.now() + 7 * 24 * hour) }));
    setSystemTime(Date.now() + 5 * 24 * hour);
    await member.mutation(tasks.submit, { assignmentId: id, revision: 0, answer: "Lima hari kemudian.", fileIds: [] });
    expect((await member.query(tasks.get, { id }))?.submission).toMatchObject({ late: false });
    expect((await member.query(tasks.list, {})).find((item) => item.id === id)).toMatchObject({ late: false, submittedAt: expect.any(Number) });
    const recent = await owner.query(tasks.adminList, { paginationOpts: { cursor: null, numItems: 5 } });
    expect(recent.page.find((item) => item.id === id)).toMatchObject({ submissionCount: 1, lateCount: 0 });
    const answer = { assignmentId: puzzle, flag: flag.flag };
    expect(await member.mutation(tasks.submitFlag, answer)).toMatchObject({ ok: true, points: 100, place: 1 });
    await owner.mutation(tasks.setStatus, { id: puzzle, revision: 0, status: "closed" });
    await expect(other.mutation(tasks.submitFlag, answer)).rejects.toThrow("sudah ditutup");
  });
});
