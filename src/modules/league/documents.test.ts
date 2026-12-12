import { describe, it, expect, setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { sha256Hex } from "../../../packages/shared/src/lib/s3-sign";
import type { ApiTest as Test } from "../../../test/api";
import { testConfig } from "../../../test/config";
import { account as sessionAccount, giveRole, systemRoleId, takeRole } from "../../../test/accounts";
import { start, stop } from "../access/view-lifecycle";
import { viewer } from "../dashboard/members";
import { seedRoles } from "../access/seed";
import { decide, reviewTeam, reviewTeams } from "./review";
import { accessLog, leagueTeamMembers, leagueTeams, leaguePayments, leagueDocuments } from "../../db/schema";
import { jobHandlers } from "../../jobs/handlers";
import { fileTests, code, put, objectKey as key, purgeAll } from "./files.testing";
import { documentDownload } from "./downloads";
import { account } from "./teams.testing";
import { leave } from "./manage";
import { current, request, confirm, remove as removeDocument } from "./documents";

const { setup, store } = fileTests("2026-12-10T10:00:00+07:00");
const settle = (t: Test) => purgeAll(t, store());

it("fails instead of acknowledging a purge without bucket configuration", async () => {
  const t = await setup();
  const ctx = { db: t.database.db, config: testConfig(), signal: new AbortController().signal };
  await expect(jobHandlers["leagueDocuments.purge"]!(ctx, { keys: ["league/old.pdf"] })).rejects.toThrow("LEAGUE_SUBMISSIONS_BUCKET");
});

async function team(t: Test, tag = "a", { paid = true } = {}) {
  const people = [await account(t, `kapten-${tag}@example.com`), await account(t, `bima-${tag}@example.com`), await account(t, `citra-${tag}@example.com`)];
  const now = Date.now();
  const rows = await t.run(async (db) => {
    const [{ id: teamId }] = await db.insert(leagueTeams).values({ season: leagueSeason, name: `Tim ${tag}`, track: "software", code: `K7M2Q9X${tag.toUpperCase()}`, inviteToken: `INVITE2${tag}`, captainId: people[0].id, createdBy: people[0].id, createdAt: now, updatedAt: now, ...(paid ? { registration: { paid: true, importedAt: now, importedBy: "staff" } } : {}) }).returning({ id: leagueTeams.id });
    const ids: string[] = [];
    for (const owner of people) ids.push(await db.insert(leagueTeamMembers).values({ teamId, season: leagueSeason, ownerId: owner.id, joinedAt: now + ids.length }).returning({ id: leagueTeamMembers.id }).then(([row]) => row.id));
    return ids;
  });
  const [captain, bima, citra] = people;
  return { captain, bima, citra, rows };
}

const jpg = (size = 2048) => { const bytes = new Uint8Array(size).fill(0x20); bytes.set([0xff, 0xd8, 0xff, 0xe0]); return bytes; };
const card = (memberId: string, extra: object = {}) => ({ memberId, kind: "pelajar", name: "ktm.jpg", type: "image/jpeg", size: 2048, ...extra });
/** One finished upload by `captain` for a member. */
async function upload(captain: Awaited<ReturnType<typeof account>>, args: ReturnType<typeof card>, bytes = jpg(args.size)) {
  const { url, documentId } = await captain.action(request, args);
  await put(url, bytes, "image/jpeg");
  expect(await captain.action(confirm, { documentId })).toEqual({});
  return { url: await captain.action(documentDownload, { documentId }), documentId };
}
describe("Tech League registration documents", () => {
  it("takes a member's document without exposing the judging code and counts it once read back", async () => {
    const t = await setup();
    const { captain, bima, rows } = await team(t);
    const { url, documentId } = await captain.action(request, card(rows[1]));
    expect(new URL(url).origin).toBe(store().env.R2_ENDPOINT!);
    expect(url).not.toContain("K7M2Q9XA");
    expect(new URL(url).searchParams.get("X-Amz-Expires")).toBe("300");
    expect(await code(captain.action(confirm, { documentId }))).toBe("RETRY");
    expect((await bima.query(current, {}))!.progress).toMatchObject({ needed: 9, missing: 9 });
    const bytes = jpg();
    await put(url, bytes, "image/jpeg");
    expect(await captain.action(confirm, { documentId })).toEqual({});
    expect(await t.run((db) => db.select().from(leagueDocuments).where(eq(leagueDocuments.id, documentId)).then(([row]) => row))).toMatchObject({ ownerId: bima.id, kind: "pelajar", status: "stored", review: "waiting", size: 2048, sha256: await sha256Hex(bytes), createdBy: captain.id });
    await put(url, new Uint8Array(bytes.length), "image/jpeg");
    const own = await bima.action(documentDownload, { documentId });
    expect(own).not.toContain("K7M2Q9XA");
    expect(new Uint8Array(await (await fetch(own)).arrayBuffer())).toEqual(bytes);
    const seen = (await bima.query(current, {}))!;
    expect(seen).toMatchObject({ captain: false, uploadsReady: true, accepted: false, progress: { needed: 9, waiting: 1, missing: 8, submitted: false } });
    expect(seen.members[1]).toMatchObject({ name: "Nama bima-a", you: true, documents: [{ kind: "pelajar", review: "waiting", file: { documentId, name: "ktm.jpg", size: 2048 } }, { kind: "instagram", review: null, file: null }, { kind: "twibbon", review: null, file: null }] });
  });

  it("takes documents only once the team has paid, by a paid attempt, staff's mark or the import, and keeps what it already stored (#857)", async () => {
    const t = await setup();
    const { captain, rows } = await team(t, "u", { paid: false });
    const teamId = (await t.run((db) => db.select().from(leagueTeams)))[0].id;
    const refusal = { code: "NOT_REGISTERED", message: "Dokumen bisa diunggah setelah timmu terdaftar. Selesaikan pembayaran di menu Pendaftaran." };
    await expect(captain.action(request, card(rows[1]))).rejects.toMatchObject(refusal);
    expect(await t.run((db) => db.select().from(leagueDocuments))).toEqual([]);
    expect(await captain.query(current, {})).toMatchObject({ registered: false, accepted: false });
    // An attempt that is still pending is not a payment.
    const now = Date.now();
    const attempt = (status: "pending" | "paid", reference: string, method: "qris" | "transfer" = "qris") => t.run((db) => db.insert(leaguePayments).values({
      teamId, season: leagueSeason, reference, status, method, amount: 71281, price: 69000, fee: 2281, wave: "early", startedBy: captain.id, createdAt: now, updatedAt: now, ...(status === "paid" ? { paidAt: now } : {}),
    }).returning({ id: leaguePayments.id }).then(([row]) => row.id));
    await attempt("pending", "TLpending");
    await expect(captain.action(request, card(rows[1]))).rejects.toMatchObject(refusal);
    // A paid attempt opens uploading; so does the import's record and staff's mark (a paid transfer).
    const paid = await attempt("paid", "TLpaid");
    const { documentId } = await upload(captain, card(rows[1]));
    expect(await captain.query(current, {})).toMatchObject({ registered: true, progress: { waiting: 1 } });
    // What was stored stays and can be read, though a team that is no longer registered can change nothing.
    await t.run((db) => db.update(leaguePayments).set({ status: "failed" }).where(eq(leaguePayments.id, paid)));
    expect(await code(captain.mutation(removeDocument, { documentId }))).toBe("NOT_REGISTERED");
    expect(await code(captain.action(request, card(rows[1], { kind: "instagram" })))).toBe("NOT_REGISTERED");
    expect(await captain.query(current, {})).toMatchObject({ registered: false, progress: { waiting: 1 } });
    await attempt("paid", "TLstaff", "transfer");
    expect(await code(captain.mutation(removeDocument, { documentId }))).toBe("OK");
    await t.run((db) => db.update(leagueTeams).set({ registration: { paid: true, importedAt: now, importedBy: "staff" } }).where(eq(leagueTeams.id, teamId)));
    expect(await captain.query(current, {})).toMatchObject({ registered: true });
  });

  it("refuses anyone but the captain, another team's member, a wrong kind or type, and a file whose bytes are not its type", async () => {
    const t = await setup();
    const { captain, bima, rows } = await team(t);
    const other = await team(t, "b");
    expect(await code(bima.action(request, card(rows[1])))).toBe("FORBIDDEN");
    expect(await code(captain.action(request, card(other.rows[1])))).toBe("NOT_FOUND");
    expect(await code(captain.action(request, card(rows[1], { kind: "paspor" })))).toBe("VALIDATION");
    expect(await code(captain.action(request, card(rows[1], { type: "image/heic" })))).toBe("VALIDATION");
    expect(await code(captain.action(request, card(rows[1], { size: 2 * 1024 * 1024 + 1 })))).toBe("VALIDATION");
    expect(await t.run((db) => db.select().from(leagueDocuments))).toEqual([]);
    const { url, documentId } = await captain.action(request, card(rows[1]));
    await put(url, new Uint8Array(2048).fill(0x41));
    expect(await captain.action(confirm, { documentId })).toEqual({ error: "Isi berkas ini bukan JPG. Simpan ulang dalam format itu, lalu unggah lagi." });
    expect((await captain.query(current, {}))!.progress.missing).toBe(9);

  });

  it("reports an unconfigured bucket", async () => {
    const t = await setup({ R2_SECRET_ACCESS_KEY: "" });
    const { captain, rows } = await team(t);
    expect(await code(captain.action(request, card(rows[1])))).toBe("UPLOADS_OFF");
    expect((await captain.query(current, {}))!.uploadsReady).toBe(false);
  });

  it("opens and closes with registration on the server's clock, and follows staging's two switches", async () => {
    const t = await setup();
    const { captain, rows } = await team(t);
    const ask = () => code(captain.action(request, card(rows[0])));
    setSystemTime(Date.parse("2026-12-06T23:59:00+07:00"));
    expect(await ask()).toBe("CLOSED");

    const early = await team(await setup({ LEAGUE_TEAMS_OPEN: "true", LEAGUE_DOCUMENTS_CLOSES_AT: "segera" }));
    expect(await code(early.captain.action(request, card(early.rows[0])))).toBe("OK");
    expect(await early.captain.query(current, {})).toMatchObject({ early: true, closesAt: Date.parse("2027-01-04T23:59:59.999+07:00") });
    const closed = await team(await setup({ LEAGUE_TEAMS_OPEN: "true", LEAGUE_DOCUMENTS_CLOSES_AT: "2026-12-06T12:00:00+07:00" }));
    await expect(closed.captain.action(request, card(closed.rows[0]))).rejects.toMatchObject({ code: "CLOSED", message: "Unggahan dokumen sudah ditutup pada Minggu, 6 Desember 2026, 12.00 WIB." });
    expect((await closed.captain.query(current, {}))!.closesAt).toBe(Date.parse("2026-12-06T12:00:00+07:00"));
    setSystemTime(Date.parse("2027-01-04T23:59:00+07:00"));
    expect(await ask()).toBe("OK");
    setSystemTime(Date.parse("2027-01-05T00:00:00+07:00"));
    expect(await ask()).toBe("CLOSED");
  });

  it("opens only the viewed member's or role's documents and links the audit to the actual staff session", async () => {
    const t = await setup();
    const { captain, bima, citra, rows } = await team(t);
    const { documentId } = await upload(captain, card(rows[1]));
    const staff = await sessionAccount(t, "owner@example.com");
    await t.mutation(seedRoles, {});
    const reason = "Periksa akses dokumen";
    const open = () => staff.action(documentDownload, { documentId });
    await staff.mutation(start, { target: { kind: "user", ownerId: bima.id }, reason });
    expect(new URL(await open()).searchParams.get("response-content-disposition")).toBe('attachment; filename="ktm.jpg"');
    expect(await code(staff.action(request, card(rows[1])))).toBe("VIEW_AS_READ_ONLY");
    await staff.mutation(stop, {});
    await staff.mutation(start, { target: { kind: "user", ownerId: citra.id }, reason });
    expect(await code(open())).toBe("NOT_FOUND");
    await staff.mutation(stop, {});
    await staff.mutation(start, { target: { kind: "role", roleId: await systemRoleId(t, "leagueDocumentReviewer") }, reason });
    expect(new URL(await open()).searchParams.get("response-content-disposition")).toBe('attachment; filename="K7M2Q9XA_PELAJAR_Nama-bima-a.jpg"');
    await staff.mutation(stop, {});
    const logs = await t.run((db) => db.select().from(accessLog));
    const opens = logs.filter((log) => log.change === "leagueDocumentDownload");
    expect(opens).toMatchObject([
      { actorId: staff.id, targetId: bima.id, to: "ktm.jpg", viewAs: { targetId: bima.id, detail: "user" } },
      { actorId: staff.id, targetId: bima.id, to: "K7M2Q9XA_PELAJAR_Nama-bima-a.jpg", viewAs: { targetId: "", detail: "role:Peninjau Dokumen Tech League" } },
    ]);
    for (const entry of opens) {
      expect(logs.filter((log) => log.viewAs?.id === entry.viewAs!.id).map((log) => log.change).sort())
        .toEqual(["leagueDocumentDownload", "viewAsEnded", "viewAsStarted"]);
    }
  });

  it("lets the captain replace a waiting document, deleting the old file, and locks an accepted one", async () => {
    const t = await setup();
    const { captain, rows } = await team(t);
    const first = await upload(captain, card(rows[1]));
    const second = await upload(captain, card(rows[1], { name: "ktm-baru.jpg", size: 3000 }));
    await settle(t);
    expect(store().objects.has(key(first.url))).toBe(false);
    expect((await t.run((db) => db.select().from(leagueDocuments).where(eq(leagueDocuments.id, first.documentId)).then(([row]) => row ?? null)))).toMatchObject({ status: "replaced" });
    expect((await captain.query(current, {}))!.members[1].documents[0]).toMatchObject({ review: "waiting", file: { documentId: second.documentId, name: "ktm-baru.jpg" } });
    await t.run((db) => db.update(leagueDocuments).set({ review: "accepted" }).where(eq(leagueDocuments.id, second.documentId)));
    expect(await code(captain.action(request, card(rows[1])))).toBe("LOCKED");
    // Asked again, it can be replaced.
    await t.run((db) => db.update(leagueDocuments).set({ review: "again", reason: "Fotonya buram." }).where(eq(leagueDocuments.id, second.documentId)));
    expect((await captain.query(current, {}))!.members[1].documents[0]).toMatchObject({ review: "again", reason: "Fotonya buram." });
    await upload(captain, card(rows[1]));
    expect((await captain.query(current, {}))!.progress).toMatchObject({ waiting: 1, again: 0 });
    await settle(t);
  });

  it("lets the captain delete a document the committee has not accepted, deleting its file, and refuses everyone else (#827)", async () => {
    const t = await setup();
    const { captain, bima, rows } = await team(t);
    const other = await team(t, "b");
    const mine = await upload(captain, card(rows[1]));
    const theirs = await upload(other.captain, card(other.rows[1]));
    const remove = (who: { mutation: typeof captain.mutation }, documentId: typeof mine.documentId) => code(who.mutation(removeDocument, { documentId }));
    // Only the captain of the team that owns the document.
    expect(await remove(bima, mine.documentId)).toBe("FORBIDDEN");
    expect(await remove(other.captain, mine.documentId)).toBe("NOT_FOUND");
    expect(await remove(captain, theirs.documentId)).toBe("NOT_FOUND");
    await settle(t);
    expect([...store().objects.keys()].sort()).toEqual([key(mine.url), key(theirs.url)].sort());
    // A waiting one goes back to "Belum diunggah", its file is deleted, and the team's numbers follow.
    expect(await remove(captain, mine.documentId)).toBe("OK");
    store().failDeletes = true;
    await expect(settle(t)).rejects.toThrow("R2 answered 500");
    store().failDeletes = false;
    await settle(t);
    expect(store().objects.has(key(mine.url))).toBe(false);
    const after = (await captain.query(current, {}))!;
    expect(after.members[1].documents[0]).toMatchObject({ review: null, file: null, uploadedAt: null });
    expect(after.progress).toMatchObject({ needed: 9, waiting: 0, missing: 9 });
    // The same again changes nothing, and the other team's document is as it was.
    expect(await remove(captain, mine.documentId)).toBe("OK");
    expect(await t.run((db) => db.select().from(leagueDocuments).where(eq(leagueDocuments.id, theirs.documentId)).then(([row]) => row ?? null))).toMatchObject({ status: "stored", review: "waiting" });
    // It can be uploaded again, and one asked again can be deleted too.
    const again = await upload(captain, card(rows[1], { name: "ktm-benar.jpg" }));
    await t.run((db) => db.update(leagueDocuments).set({ review: "again", reason: "Fotonya buram." }).where(eq(leagueDocuments.id, again.documentId)));
    expect(await remove(captain, again.documentId)).toBe("OK");
    await settle(t);
    expect((await captain.query(current, {}))!.members[1].documents[0]).toMatchObject({ review: null, reason: null, file: null });
  });

  it("keeps an accepted document, and refuses a deletion once the window has closed (#827)", async () => {
    const t = await setup();
    const { captain, rows } = await team(t);
    const first = await upload(captain, card(rows[1]));
    await t.run((db) => db.update(leagueDocuments).set({ review: "accepted" }).where(eq(leagueDocuments.id, first.documentId)));
    const remove = () => code(captain.mutation(removeDocument, { documentId: first.documentId }));
    expect(await remove()).toBe("LOCKED");
    expect(await t.run((db) => db.select().from(leagueDocuments).where(eq(leagueDocuments.id, first.documentId)).then(([row]) => row ?? null))).toMatchObject({ status: "stored", review: "accepted" });
    // Asked again by the committee, it can go; after the window closes, nothing can.
    await t.run((db) => db.update(leagueDocuments).set({ review: "again", reason: "Salah berkas." }).where(eq(leagueDocuments.id, first.documentId)));
    setSystemTime(Date.parse("2027-01-05T00:00:00+07:00"));
    expect(await remove()).toBe("CLOSED");
    expect(await t.run((db) => db.select().from(leagueDocuments).where(eq(leagueDocuments.id, first.documentId)).then(([row]) => row ?? null))).toMatchObject({ status: "stored", review: "again" });
    setSystemTime(Date.parse("2027-01-04T23:59:00+07:00"));
    expect(await remove()).toBe("OK");
    await settle(t);
    expect(store().objects.has(key(first.url))).toBe(false);
  });

  it("deletes a member's documents and files when they leave the team, and stops counting them", async () => {
    const t = await setup();
    const { captain, bima, rows } = await team(t);
    const mine = await upload(captain, card(rows[0]));
    const theirs = await upload(captain, card(rows[1]));
    // A registered team's members leave only by a confirmed withdrawal (#589), so the team stands unpaid when Bima leaves.
    await t.run(async (db) => { const team = (await db.select().from(leagueTeams))[0]; await db.update(leagueTeams).set({ registration: null }).where(eq(leagueTeams.id, team.id)); });
    await bima.mutation(leave, {});
    await settle(t);
    expect(store().objects.has(key(theirs.url))).toBe(false);
    expect(await t.run((db) => db.select().from(leagueDocuments).where(eq(leagueDocuments.id, theirs.documentId)).then(([row]) => row ?? null))).toBeNull();
    expect((await captain.query(current, {}))!.progress).toMatchObject({ needed: 6, waiting: 1, missing: 5 });
    expect(await t.run((db) => db.select().from(leagueDocuments).where(eq(leagueDocuments.id, mine.documentId)).then(([row]) => row ?? null))).not.toBeNull();
  });

});

it("notifies the team and the review queue without any document data", async () => {
  const t = await setup();
  const { captain, rows } = await team(t);
  const [teamRow] = await t.run((db) => db.select().from(leagueTeams));
  const notices: string[] = [];
  const listener = await t.database.db.$client.listen("live", (body) => { notices.push(body); });
  try {
    await upload(captain, card(rows[1]));
    for (let i = 0; notices.length < 2 && i < 100; i++) await Bun.sleep(10);
    expect(notices.map((body) => JSON.parse(body))).toEqual([
      { topic: `team:${teamRow.id}`, queries: ["league.mine", "leagueDocuments.current", "leagueSubmissions.current"] },
      { topic: "staff:documents", queries: ["leagueDocuments.reviewTeams", "leagueDocuments.reviewTeam", "leagueStaff.teams", "leagueStaff.summary"] },
    ]);
  } finally {
    await listener.unlisten();
  }
});

it("lets reviewers accept a document or ask for it again with a reason, oldest first, and logs each decision", async () => {
  const t = await setup();
  const { captain, bima, rows } = await team(t);
  await t.mutation(seedRoles, {});
  const member = (email: string) => account(t, email);
  const [owner, granted] = [await member("owner@example.com"), await member("pemeriksa@example.com")];
  const waiting = { search: "", state: "waiting", track: "all", page: 1, pageSize: 25 } as const;
  const first = await upload(captain, card(rows[1]));
  setSystemTime(Date.now() + 60_000);
  const second = await upload(captain, card(rows[1], { kind: "twibbon", name: "twibbon.jpg" }));
  // Not a reviewer until an owner gives the role, which is logged.
  expect(await code(granted.query(reviewTeams, waiting))).toBe("FORBIDDEN");
  expect(await code(granted.mutation(decide, { documentId: first.documentId, decision: "accepted" }))).toBe("FORBIDDEN");
  await giveRole(t, owner, granted.id, "leagueDocumentReviewer");
  expect(await granted.query(viewer, {})).toMatchObject({ role: "member", permissions: expect.arrayContaining(["league.documents.review"]) });
  const { rows: teams } = await granted.query(reviewTeams, waiting);
  expect(teams.map((row) => [row.name, row.documents.waiting, row.paid])).toEqual([["Tim a", 2, true]]);
  expect((await granted.query(reviewTeam, { code: teams[0].code }))!.members[1].documents.map((item) => item.file?.id ?? null)).toEqual([first.documentId, null, second.documentId]);
  await granted.mutation(decide, { documentId: first.documentId, decision: "accepted" });
  expect(await code(granted.mutation(decide, { documentId: second.documentId, decision: "again", reason: "  " }))).toBe("VALIDATION");
  await granted.mutation(decide, { documentId: second.documentId, decision: "again", reason: " Tangkapan layarnya   terpotong. " });
  await granted.mutation(decide, { documentId: second.documentId, decision: "again", reason: "Tangkapan layarnya terpotong." });
  expect((await bima.query(current, {}))!.members[1].documents.map((item) => [item.review, item.reason])).toEqual([["accepted", null], [null, null], ["again", "Tangkapan layarnya terpotong."]]);
  expect(await code(captain.action(request, card(rows[1])))).toBe("LOCKED");
  const what = (kind: string) => `${kind} · Nama bima-a, tim “Tim a”`;
  expect((await t.run((db) => db.select().from(accessLog))).map((row) => [row.change, row.actorId, row.targetId, row.from, row.to])).toEqual([
    ["roleAssigned", owner.id, granted.id, "", "Peninjau Dokumen Tech League"],
    ["leagueDocumentReview", granted.id, bima.id, what("Bukti pelajar atau mahasiswa aktif"), "accepted"],
    ["leagueDocumentReview", granted.id, bima.id, what("Bukti unggahan twibbon"), "again: Tangkapan layarnya terpotong."],
  ]);
  await takeRole(t, owner, granted.id, "leagueDocumentReviewer");
  expect(await code(granted.query(reviewTeams, waiting))).toBe("FORBIDDEN");
  // A reviewer who is in the team does not decide on its documents.
  await t.run(async (db) => { await db.insert(leagueTeamMembers).values({ teamId: (await db.select().from(leagueTeamMembers).where(eq(leagueTeamMembers.id, rows[0])).then(([row]) => row))!.teamId, season: leagueSeason, ownerId: owner.id, joinedAt: Date.now() }); });
  expect(await code(owner.mutation(decide, { documentId: second.documentId, decision: "accepted" }))).toBe("FORBIDDEN");
});
