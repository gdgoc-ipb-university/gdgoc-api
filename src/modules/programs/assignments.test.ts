// From convex/assignments.test.ts and convex/flags.test.ts.
import { afterEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { toJakartaInput } from "../../../packages/shared/src/lib/assignment";
import { account } from "../../../test/accounts";
import { type ApiTest, apiTest } from "../../../test/api";
import { assignmentFlags, assignmentSlugs, assignments, flagAttempts, flagSolves } from "../../db/schema/programs";
import * as tasks from "./assignments";
import { seedCatalyst } from "./cohorts";

let current: ApiTest;
afterEach(async () => { await current?.database.drop(); });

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
    await expect(member.query(tasks.slugPreview, { slug: "x" })).rejects.toThrow("hanya untuk pemegang izin");
    await owner.mutation(tasks.update, { id: first, revision: 0, values: { ...values(), slug: "Landing komunitas" } });
    expect(await t.run((tx) => tx.select().from(assignmentSlugs).where(eq(assignmentSlugs.assignmentId, first)))).toHaveLength(2);
    await owner.mutation(tasks.remove, { id: first, revision: 1 });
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
