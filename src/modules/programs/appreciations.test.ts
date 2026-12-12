import { afterEach, describe, expect, it } from "bun:test";
import { serializeSignedCookie } from "better-call";
import { emptyAppreciation, validateAppreciation } from "../../../packages/shared/src/lib/appreciation";
import { type ApiTest, apiTest } from "../../../test/api";
import { testConfig } from "../../../test/config";
import { createApp } from "../../app";
import { authSession, authUser } from "../../db/schema/auth";
import { memberProfiles } from "../../db/schema/members";
import { appreciationReviews, appreciations } from "../../db/schema/programs";
import * as posts from "./appreciations";

// Ported from convex/appreciations.test.ts.
const page = { numItems: 12, cursor: null };
const complete = {
  ...emptyAppreciation, fullName: "Member Pengujian", memberType: "Member", campus: "Kampus Bogor",
  instagram: "member.test", achievement: "Juara 1 UI/UX", eventName: "Kompetisi Pengujian", organizer: "Panitia Pengujian",
  level: "Nasional", participation: "Individu", eventDate: "2026-08-10", story: "Tim membuat rancangan aplikasi untuk pembelajaran.",
  documentationLinks: "https://example.com/dokumentasi", publicationConsent: true,
};

let current: ApiTest | undefined;
async function setup() {
  current = await apiTest({ APPRECIATION_ADMIN_EMAILS: "editor@example.com" });
  return current;
}
afterEach(async () => { await current?.database.drop(); current = undefined; });

async function user(t: ApiTest, email = "member@example.com", verified = true) {
  const id = crypto.randomUUID(), at = new Date();
  await t.run((tx) => tx.insert(authUser).values({ id, email, name: "Member Pengujian", emailVerified: verified, createdAt: at, updatedAt: at }));
  return Object.assign(t.withIdentity({ subject: id, email }), { id });
}

describe("private appreciation workflow", () => {
  it("offers BoD as the role only to members staff tagged as BoD", async () => {
    const t = await setup(); const member = await user(t);
    const first = await member.mutation(posts.create, { clientId: crypto.randomUUID() });
    const ownerId = (await member.query(posts.get, { id: first })).ownerId;
    await member.mutation(posts.save, { id: first, revision: 0, values: { ...complete, memberType: "BoD" } });
    await expect(member.mutation(posts.submit, { id: first, revision: 1 })).rejects.toThrow("Lengkapi isian");
    await t.run((ctx) => ctx.insert(memberProfiles).values({ ownerId, fullName: "Member Pengujian", campus: "Kampus Bogor", studyProgram: "", nextStep: 5, revision: 5, updatedAt: Date.now(), completedAt: Date.now(), memberType: "bod" }));
    const second = await member.mutation(posts.create, { clientId: crypto.randomUUID() });
    expect((await member.query(posts.get, { id: second })).values.memberType).toBe("BoD");
    expect(await member.mutation(posts.submit, { id: first, revision: 1 })).toBe(first);
  });

  it("requires an active verified session, including for guessed record IDs", async () => {
    const t = await setup();
    await expect(t.query(posts.mine, { paginationOpts: page })).rejects.toThrow("Masuk kembali");
    await expect(t.mutation(posts.create, { clientId: crypto.randomUUID() })).rejects.toThrow("Masuk kembali");
    const unverified = await user(t, "unverified@example.com", false);
    const expired = await user(t, "expired@example.com");
    await expect(unverified.mutation(posts.create, { clientId: crypto.randomUUID() })).rejects.toThrow("Masuk kembali");

    // Session expiry is checked at the HTTP boundary.
    const config = testConfig(), token = crypto.randomUUID(), at = new Date(Date.now() - 60_000);
    await t.run((tx) => tx.insert(authSession).values({ id: crypto.randomUUID(), userId: expired.id, token, createdAt: at, updatedAt: at, expiresAt: at }));
    const cookie = (await serializeSignedCookie("better-auth.session_token", token, config.betterAuthSecret)).split(";")[0]!;
    const app = createApp({ db: t.database.db, config });
    await app.modules;
    const res = await app.handle(new Request(config.siteUrl + "/appreciations/mine", {
      method: "POST", headers: { origin: config.siteUrl, cookie, "content-type": "application/json" }, body: JSON.stringify({ paginationOpts: page }),
    }));
    expect(res.status).toBe(401);
    expect(await res.text()).toContain("Masuk kembali");
  });

  it("saves partial drafts, restores them, and creates only one draft for a retried request", async () => {
    const t = await setup(); const member = await user(t); const clientId = crypto.randomUUID();
    const id = await member.mutation(posts.create, { clientId });
    expect(await member.mutation(posts.create, { clientId })).toBe(id);
    const values = { ...emptyAppreciation, achievement: "Belum selesai", story: "Paragraf pertama" };
    const saved = await member.mutation(posts.save, { id, revision: 0, values });
    expect(saved.revision).toBe(1);
    expect((await member.query(posts.get, { id })).values).toEqual(values);
    expect((await member.query(posts.mine, { paginationOpts: page })).page).toHaveLength(1);
    await expect(member.mutation(posts.submit, { id, revision: 1 })).rejects.toThrow("Lengkapi isian");
  });

  it("prevents other members from reading, editing, submitting, deleting, or reviewing a draft", async () => {
    const t = await setup(); const owner = await user(t); const other = await user(t, "other@example.com");
    const id = await owner.mutation(posts.create, { clientId: crypto.randomUUID() });
    expect((await other.query(posts.mine, { paginationOpts: page })).page).toEqual([]);
    await expect(other.query(posts.get, { id })).rejects.toThrow("tidak ditemukan");
    await expect(other.mutation(posts.save, { id, revision: 0, values: complete })).rejects.toThrow("tidak ditemukan");
    await expect(other.mutation(posts.submit, { id, revision: 0 })).rejects.toThrow("tidak ditemukan");
    await expect(other.mutation(posts.removeDraft, { id, revision: 0 })).rejects.toThrow("tidak ditemukan");
    await expect(other.query(posts.queue, { status: "submitted", paginationOpts: page })).rejects.toThrow("“Tinjau apresiasi”");
    await expect(other.mutation(posts.review, { id, revision: 0, status: "published", note: "", postUrl: "https://www.instagram.com/p/test/" })).rejects.toThrow("“Tinjau apresiasi”");
  });

  it("rejects stale overwrites but accepts an identical transport retry", async () => {
    const member = await user(await setup());
    const id = await member.mutation(posts.create, { clientId: crypto.randomUUID() });
    await member.mutation(posts.save, { id, revision: 0, values: complete });
    expect((await member.mutation(posts.save, { id, revision: 0, values: complete })).revision).toBe(1);
    await expect(member.mutation(posts.save, { id, revision: 0, values: { ...complete, story: "Overwrite" } })).rejects.toThrow("perangkat lain");
    await expect(member.mutation(posts.removeDraft, { id, revision: 0 })).rejects.toThrow("perangkat lain");
    expect((await member.query(posts.get, { id })).values.story).toBe(complete.story);
  });

  it("validates submissions on the server, locks sent content, and makes repeated submits idempotent", async () => {
    const member = await user(await setup());
    const id = await member.mutation(posts.create, { clientId: crypto.randomUUID() });
    await member.mutation(posts.save, { id, revision: 0, values: { ...complete, documentationLinks: "javascript:alert(1)" } });
    await expect(member.mutation(posts.submit, { id, revision: 1 })).rejects.toThrow("Lengkapi isian");
    await member.mutation(posts.save, { id, revision: 1, values: complete });
    expect(await member.mutation(posts.submit, { id, revision: 2 })).toBe(id);
    expect(await member.mutation(posts.submit, { id, revision: 2 })).toBe(id);
    const doc = await member.query(posts.get, { id });
    expect(doc.status).toBe("submitted"); expect(doc.revision).toBe(3);
    await expect(member.mutation(posts.save, { id, revision: 3, values: complete })).rejects.toThrow("sudah terkirim");
    await expect(member.mutation(posts.removeDraft, { id, revision: 3 })).rejects.toThrow("Hanya draft");
  });

  it("supports restricted review, a revision round, and a verified Instagram publication link", async () => {
    const t = await setup(); const member = await user(t); const admin = await user(t, "editor@example.com");
    const id = await member.mutation(posts.create, { clientId: crypto.randomUUID() });
    expect((await admin.query(posts.queue, { status: "submitted", paginationOpts: page })).page).toEqual([]);
    await expect(admin.query(posts.get, { id })).rejects.toThrow("tidak ditemukan");
    await member.mutation(posts.save, { id, revision: 0, values: complete });
    await member.mutation(posts.submit, { id, revision: 1 });
    expect((await admin.query(posts.queue, { status: "submitted", paginationOpts: page })).page).toHaveLength(1);
    await expect(admin.mutation(posts.review, { id, revision: 2, status: "revision", note: "", postUrl: "" })).rejects.toThrow("Jelaskan");
    await admin.mutation(posts.review, { id, revision: 2, status: "revision", note: "Tambahkan foto tim.", postUrl: "" });
    expect((await member.query(posts.get, { id })).reviewNote).toBe("Tambahkan foto tim.");
    await member.mutation(posts.save, { id, revision: 3, values: { ...complete, documentationLinks: "https://example.com/dokumentasi\nhttps://example.com/foto" } });
    await member.mutation(posts.submit, { id, revision: 4 });
    await expect(admin.mutation(posts.review, { id, revision: 5, status: "published", note: "", postUrl: "https://example.com/" })).rejects.toThrow("Instagram");
    await admin.mutation(posts.review, { id, revision: 5, status: "published", note: "Sudah terbit.", postUrl: "https://www.instagram.com/p/test-post/" });
    const doc = await member.query(posts.get, { id });
    expect(doc.status).toBe("published"); expect(doc.postUrl).toContain("instagram.com/p/");
    expect(await t.run((ctx) => ctx.select().from(appreciationReviews))).toHaveLength(2);
  });

  it("filters the queue, shows who is handling a submission, and lists its review history", async () => {
    const t = await setup(); const first = await user(t); const second = await user(t, "dua@example.com"); const admin = await user(t, "editor@example.com");
    const submitted = async (member: typeof first, values: typeof complete) => {
      const id = await member.mutation(posts.create, { clientId: crypto.randomUUID() });
      await member.mutation(posts.save, { id, revision: 0, values });
      await member.mutation(posts.submit, { id, revision: 1 });
      return id;
    };
    const national = await submitted(first, complete);
    await submitted(second, { ...complete, fullName: "Dua Pengujian", achievement: "Finalis Hackathon Kota", level: "Regional", campus: "Universitas Pakuan" });
    const find = (filter: Partial<{ search: string; level: string; campus: string }>, status: "submitted" | "reviewing" = "submitted") =>
      admin.query(posts.search, { status, search: "", level: "", campus: "", ...filter });

    await expect(first.query(posts.search, { status: "submitted", search: "", level: "", campus: "" })).rejects.toThrow("“Tinjau apresiasi”");
    await expect(first.query(posts.history, { id: national })).rejects.toThrow("“Tinjau apresiasi”");
    expect((await find({ search: "hackathon" })).results.map((row) => row.values.fullName)).toEqual(["Dua Pengujian"]);
    expect((await find({ search: "  dua   PENGUJIAN " })).results).toHaveLength(1);
    expect((await find({ level: "Nasional" })).results.map((row) => row.id)).toEqual([national]);
    expect((await find({ campus: "pakuan" })).results.map((row) => row.values.level)).toEqual(["Regional"]);
    expect(await find({ search: "tidak ada" })).toEqual({ results: [], truncated: false });

    await admin.mutation(posts.review, { id: national, revision: 2, status: "reviewing", note: "", postUrl: "" });
    expect((await admin.query(posts.queue, { status: "reviewing", paginationOpts: page })).page[0]).toMatchObject({ id: national, handlerName: "Member Pengujian" });
    expect((await find({ level: "Nasional" }, "reviewing")).results[0]).toMatchObject({ handlerName: "Member Pengujian" });
    expect((await admin.query(posts.queue, { status: "submitted", paginationOpts: page })).page[0]).toMatchObject({ handlerName: null });
    await admin.mutation(posts.review, { id: national, revision: 3, status: "revision", note: "Tambahkan foto tim.", postUrl: "" });
    expect((await admin.query(posts.history, { id: national })).map((row) => [row.status, row.note, row.reviewerName])).toEqual([
      ["reviewing", "", "Member Pengujian"], ["revision", "Tambahkan foto tim.", "Member Pengujian"],
    ]);
  });

  it("rejects oversized draft payloads and limits unfinished drafts per member", async () => {
    const t = await setup(), member = await user(t);
    const id = await member.mutation(posts.create, { clientId: crypto.randomUUID() });
    await expect(member.mutation(posts.save, { id, revision: 0, values: { ...complete, story: "x".repeat(2401) } })).rejects.toThrow("terlalu panjang");
    for (let i = 1; i < 10; i++) await member.mutation(posts.create, { clientId: crypto.randomUUID() });
    await expect(member.mutation(posts.create, { clientId: crypto.randomUUID() })).rejects.toThrow("10 draft");
    await member.mutation(posts.removeDraft, { id, revision: 0 });
    // Even with tied timestamps, the next page must pick up after the last row.
    await t.run((tx) => tx.update(appreciations).set({ updatedAt: 1, creationTime: 1 }));
    const first = await member.query(posts.mine, { paginationOpts: { numItems: 4, cursor: null } });
    const next = await member.query(posts.mine, { paginationOpts: { ...page, cursor: first.continueCursor } });
    expect(first.isDone).toBe(false);
    expect(next.isDone).toBe(true);
    expect(new Set([...first.page, ...next.page].map((row) => row.id)).size).toBe(9);
  });
});

describe("publication validation", () => {
  it("accepts a complete story and validates teams, consent, real dates, and public https links", () => {
    expect(validateAppreciation(complete, new Date("2026-09-24"))).toEqual({});
    const errors = validateAppreciation({ ...complete, participation: "Tim", eventDate: "2026-02-30", instagram: "https://instagram.com/test", publicationConsent: false, documentationLinks: "https://user:password@example.com/doc" });
    for (const key of ["teamName", "teamMembers", "eventDate", "instagram", "publicationConsent", "documentationLinks"]) expect(errors).toHaveProperty(key);
    expect(validateAppreciation({ ...complete, eventDate: "2099-01-01" })).toHaveProperty("eventDate");
    expect(validateAppreciation({ ...complete, documentationLinks: "https://127.0.0.1/doc" })).toHaveProperty("documentationLinks");
  });

  it("accepts only achievements announced in the current chapter year, 1 July 2026 to 1 July 2027 inclusive", () => {
    const after = new Date("2027-08-15T00:00:00+07:00");
    const period = /1 Juli 2026 – 1 Juli 2027/;
    for (const eventDate of ["2026-07-01", "2027-01-15", "2027-07-01"]) expect(validateAppreciation({ ...complete, eventDate }, after)).toEqual({});
    for (const eventDate of ["2026-06-30", "2025-12-01", "2027-07-02", "2028-01-01"]) expect(validateAppreciation({ ...complete, eventDate }, after).eventDate).toMatch(period);
    // Inside the period but not yet announced: the older "already happened" rule still applies.
    expect(validateAppreciation({ ...complete, eventDate: "2026-12-01" }, new Date("2026-09-30T12:00:00+07:00")).eventDate).toMatch(/sudah berlangsung/);
    // Today counts in Bogor time: 30 September 23:30 WIB is still the 30th there.
    expect(validateAppreciation({ ...complete, eventDate: "2026-09-30" }, new Date("2026-09-30T16:30:00Z"))).toEqual({});
  });

  it("refuses a submission from outside the chapter year on the server", async () => {
    const member = await user(await setup());
    const id = await member.mutation(posts.create, { clientId: crypto.randomUUID() });
    await member.mutation(posts.save, { id, revision: 0, values: { ...complete, eventDate: "2026-06-30" } });
    await expect(member.mutation(posts.submit, { id, revision: 1 })).rejects.toThrow("Lengkapi isian");
    await member.mutation(posts.save, { id, revision: 1, values: complete });
    expect(await member.mutation(posts.submit, { id, revision: 2 })).toBe(id);
  });
});

describe("rich story and reviewer note (#288)", () => {
  const doc = (...content: unknown[]) => JSON.stringify({ type: "doc", content });
  const paragraph = (text: string, marks?: unknown[]) => ({ type: "paragraph", content: [{ type: "text", text, ...(marks ? { marks } : {}) }] });

  it("keeps the story's sanitized document through submission and review, with the reviewer's note beside it", async () => {
    const t = await setup(); const member = await user(t); const admin = await user(t, "editor@example.com");
    const id = await member.mutation(posts.create, { clientId: crypto.randomUUID() });
    const sent = doc({ type: "paragraph" }, paragraph("Tim merancang aplikasi."), paragraph("Lihat prototipe", [{ type: "link", attrs: { href: "https://example.com/figma", target: "_blank" } }]), { type: "paragraph" });
    await member.mutation(posts.save, { id, revision: 0, values: { ...complete, story: "diabaikan", storyDoc: sent } });
    const draft = await member.query(posts.get, { id });
    expect(draft.values.story).toBe("Tim merancang aplikasi.\nLihat prototipe");
    expect(JSON.parse(draft.values.storyDoc!)).toEqual({ type: "doc", content: [paragraph("Tim merancang aplikasi."), paragraph("Lihat prototipe", [{ type: "link", attrs: { href: "https://example.com/figma" } }])] });
    await member.mutation(posts.submit, { id, revision: 1 });
    expect((await admin.query(posts.queue, { status: "submitted", paginationOpts: page })).page[0].values).toMatchObject({ story: draft.values.story, storyDoc: draft.values.storyDoc });

    const note = doc(paragraph("Tambahkan foto tim:"), { type: "bulletList", content: [{ type: "listItem", content: [paragraph("Foto saat presentasi")] }] });
    await expect(admin.mutation(posts.review, { id, revision: 2, status: "revision", note: "isi lama", noteDoc: doc({ type: "paragraph" }), postUrl: "" })).rejects.toThrow("Jelaskan");
    await admin.mutation(posts.review, { id, revision: 2, status: "revision", note: "", noteDoc: note, postUrl: "" });
    const revising = await member.query(posts.get, { id });
    expect(revising).toMatchObject({ reviewNote: "Tambahkan foto tim:\nFoto saat presentasi", reviewNoteDoc: note });
    expect((await admin.query(posts.history, { id }))[0]).toMatchObject({ note: revising.reviewNote, noteDoc: note });

    // A tab from before the editor sends plain text, which drops the stored document, for the story and for the note.
    await member.mutation(posts.save, { id, revision: 3, values: complete });
    expect((await member.query(posts.get, { id })).values).not.toHaveProperty("storyDoc");
    await member.mutation(posts.submit, { id, revision: 4 });
    await admin.mutation(posts.review, { id, revision: 5, status: "reviewing", note: "Sedang dicek.", postUrl: "" });
    expect(await member.query(posts.get, { id })).toMatchObject({ reviewNoteDoc: null });
    expect((await admin.query(posts.history, { id }))[1]).toMatchObject({ note: "Sedang dicek.", noteDoc: null });
  });

  it("counts the story as the editor does, tells a retry from a conflict by its document, and refuses unknown documents", async () => {
    const t = await setup(); const member = await user(t); const admin = await user(t, "editor@example.com");
    const id = await member.mutation(posts.create, { clientId: crypto.randomUUID() });
    // 600 lines of four characters is 2,400 for the editor, though the plain text adds 599 line breaks.
    const lines = (count: number) => Array.from({ length: count }, () => paragraph("abcd"));
    const full = { ...complete, storyDoc: doc(...lines(600)) };
    expect(validateAppreciation(full)).toEqual({});
    await member.mutation(posts.save, { id, revision: 0, values: full });
    expect(await member.mutation(posts.save, { id, revision: 0, values: full })).toMatchObject({ revision: 1 });
    await expect(member.mutation(posts.save, { id, revision: 0, values: { ...full, storyDoc: doc(...lines(599), paragraph("abcd", [{ type: "bold" }])) } })).rejects.toThrow("berubah");
    await member.mutation(posts.submit, { id, revision: 1 });
    await expect(admin.mutation(posts.review, { id, revision: 2, status: "reviewing", note: "", noteDoc: doc({ type: "image" }), postUrl: "" })).rejects.toThrow("Format catatan");

    const other = await member.mutation(posts.create, { clientId: crypto.randomUUID() });
    await expect(member.mutation(posts.save, { id: other, revision: 0, values: { ...full, storyDoc: doc(...lines(600), paragraph("x")) } })).rejects.toThrow("terlalu panjang");
    await expect(member.mutation(posts.save, { id: other, revision: 0, values: { ...complete, storyDoc: doc({ type: "image" }) } })).rejects.toThrow("Format cerita");
    expect(validateAppreciation({ ...complete, storyDoc: "{bukan json" })).toEqual({ story: expect.stringContaining("Format cerita") });
    expect(validateAppreciation({ ...complete, storyDoc: doc({ type: "paragraph" }) })).toEqual({ story: expect.stringContaining("Ceritakan") });
  });
});
