import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import type { ApiTest as Test } from "../../../test/api";
import { testConfig } from "../../../test/config";
import { serve } from "../../routes";
import { leagueDocuments, leagueTeams, leagueTeamMembers, leaguePayments, leagueSubmissions, leagueSubmissionVersions, leagueUploads } from "../../db/schema";
import { at, account, leagueTests } from "./teams.testing";
import { code } from "./files.testing";
import { current, save, staffSubmissions } from "./submissions";
import { mine } from "./mine";
import { request } from "./uploads";
import { receiptPattern, submissionLimits } from "../../../packages/shared/src/lib/league-submission";
import { leagueSeason, type LeagueTrack } from "../../../packages/shared/src/lib/league-team";

const setup = leagueTests();
beforeEach(() => at("2026-12-22T10:00:00+07:00"));

/** Every member's registration documents, uploaded and in `review`, as Dokumen leaves them (#520). */
async function documents(t: Test, teamId: string, review: "waiting" | "accepted" | "again" = "waiting", kinds = ["pelajar", "instagram", "twibbon"]) {
  await t.run(async (db) => {
    for (const member of await db.select().from(leagueTeamMembers).where(eq(leagueTeamMembers.teamId, teamId))) for (const kind of kinds) {
      await db.insert(leagueDocuments).values({ teamId, season: leagueSeason, ownerId: member.ownerId, kind, format: "jpg", key: `d/${member.id}/${kind}.jpg`, name: `${kind}.jpg`, type: "image/jpeg", size: 2048, status: "stored", review, createdBy: member.ownerId, createdAt: Date.now(), checkedAt: Date.now() });
    }
  });
}

/** A team of a captain and one teammate, paid unless `paid` is false, with its registration documents uploaded unless `withDocuments` is false. */
async function team(t: Test, track: LeagueTrack = "software", paid = true, withDocuments = true) {
  const [captain, mate] = [await account(t, `kapten-${track}@example.com`), await account(t, `anggota-${track}@example.com`)];
  const now = Date.now();
  const teamId = await t.run(async (db) => {
    const [{ id: id }] = await db.insert(leagueTeams).values({ season: leagueSeason, name: `Tim ${track}`, track, code: "K7M2Q9XA", inviteToken: "INVITE23", captainId: captain.id, createdBy: captain.id, createdAt: now, updatedAt: now }).returning({ id: leagueTeams.id });
    for (const owner of [captain, mate]) await db.insert(leagueTeamMembers).values({ teamId: id, season: leagueSeason, ownerId: owner.id, joinedAt: now });
    if (paid) await db.insert(leaguePayments).values({ teamId: id, season: leagueSeason, reference: "TL23456789ABCDEFGHJK", status: "paid", method: "qris", amount: 79000, wave: "regular", startedBy: captain.id, createdAt: now, updatedAt: now, paidAt: now });
    return id;
  });
  if (withDocuments) await documents(t, teamId);
  return { captain, mate, teamId };
}

/** Stored uploads of the team, one per item, as finished uploads leave them: not part of any submission until a save names them. */
async function uploads(t: Test, teamId: string, captainId: string, fields: string[], sha256?: string) {
  return t.run(async (db) => {
    const files = [];
    for (const field of fields) files.push({ field, uploadId: await db.insert(leagueUploads).values({
      teamId, season: leagueSeason, field, format: "pdf", key: `2026-27/K7M2Q9XA/${field}/${crypto.randomUUID()}.pdf`, name: `${field}.pdf`, type: "application/pdf", size: 1234,
      status: "stored", sha256: sha256 ?? Buffer.from(`${field}${Math.random()}`).toString("hex").padEnd(64, "0").slice(0, 64), createdBy: captainId, createdAt: Date.now(), checkedAt: Date.now(),
    }).returning({ id: leagueUploads.id }).then(([row]) => row.id) });
    return files;
  });
}

const softwareLinks = [{ field: "repositori", url: "github.com/tim/proyek" }, { field: "aplikasi", url: "https://tim.example.com" }, { field: "video", url: "https://youtu.be/abc" }];
const softwareFiles = ["proposal", "poster", "orisinalitas"];
describe("Tech League submissions", () => {
  /** The whole form of a team: its category's links and one stored upload per file item. */
  const formOf = async (t: Test, teamId: string, captainId: string, video = "https://youtu.be/abc") =>
    ({ base: 0, links: [...softwareLinks.slice(0, 2), { field: "video", url: video }], files: await uploads(t, teamId, captainId, softwareFiles), accepted: true });

  it("lets only the captain of a registered team hand in, and tells the others why", async () => {
    const t = await setup();
    const unpaid = await team(t, "uiux", false);
    const nothing = { base: 0, links: [], files: [], accepted: true };
    await expect(unpaid.captain.mutation(save, nothing)).rejects.toMatchObject({ code: "NOT_REGISTERED", message: expect.stringContaining("menu Pendaftaran") });
    expect(await unpaid.mate.query(current, {})).toMatchObject({ registered: false, captain: false, track: "uiux", draft: null, final: null, changed: false });
    const paid = await team(t);
    expect(await code(paid.mate.mutation(save, nothing))).toBe("FORBIDDEN");
    // A team staff imported as paid counts as registered too: it gets as far as being told what is missing.
    await t.run((db) => db.update(leagueTeams).set({ registration: { paid: true, importedAt: Date.now(), importedBy: "staff" } }).where(eq(leagueTeams.id, unpaid.teamId)));
    expect(await code(unpaid.captain.mutation(save, nothing))).toBe("INCOMPLETE");
    expect(await t.query(current, {})).toBeNull();
  });

  it("follows the window on the server's clock: from 21 December to 23.59 WIB on 6 January", async () => {
    const t = await setup();
    const { captain, teamId } = await team(t);
    const early = await formOf(t, teamId, captain.id);
    at("2026-12-20T23:59:59+07:00");
    await expect(captain.mutation(save, early)).rejects.toMatchObject({ code: "CLOSED", message: expect.stringMatching(/dibuka/) });
    at("2026-12-21T00:00:00+07:00");
    const form = await formOf(t, teamId, captain.id);
    expect(await captain.mutation(save, form)).toMatchObject({ version: 1 });
    at("2027-01-06T23:59:59+07:00");
    const last = { ...form, base: 1, links: [...softwareLinks.slice(0, 2), { field: "video", url: "https://youtu.be/akhir" }] };
    expect(await captain.mutation(save, last)).toMatchObject({ version: 2 });
    at("2027-01-07T00:00:00+07:00");
    await expect(captain.mutation(save, { ...form, base: 2 })).rejects.toMatchObject({ code: "CLOSED", message: expect.stringMatching(/ditutup/) });
    // A retry of what was handed in before the deadline still answers with its receipt.
    expect(await captain.mutation(save, last)).toMatchObject({ version: 2 });
  });

  it("stamps Kumpulkan before session lookup, not when the transaction finishes", async () => {
    const t = await setup();
    const { captain, teamId } = await team(t);
    const form = await formOf(t, teamId, captain.id);
    const submit = serve({ ...t.deps, identityOf: async () => {
      at("2027-01-07T00:00:00.000+07:00");
      return { subject: captain.id };
    } }, save);
    const request = new Request("http://localhost/leagueSubmissions/save", {
      method: "POST", headers: { origin: t.config.siteUrl, "x-received-at": "0" },
    });
    at("2027-01-06T23:59:59.999+07:00");
    const submittedAt = Date.now();
    const receipt = await submit({ request, body: form });
    expect(receipt).toMatchObject({ submittedAt, version: 1 });
    expect((await captain.query(current, {}))?.final?.submittedAt).toBe(submittedAt);
    expect(await submit({ request, body: form })).toEqual(receipt);
    const edit = { ...form, base: 1, links: [...form.links.slice(0, 2), { field: "video", url: "https://youtu.be/late" }] };
    await expect(submit({ request, body: edit })).rejects.toMatchObject({ code: "CLOSED" });
  });

  it("opens early only under staging's switch, and still closes at the deadline", async () => {
    for (const value of ["1", "TRUE", "yes"]) expect(testConfig({ LEAGUE_SUBMISSIONS_OPEN: value }).leagueSubmissionsOpen).toBe(false);
    const t = await setup({ LEAGUE_SUBMISSIONS_OPEN: "true" });
    const { captain, teamId } = await team(t);
    at("2026-12-06T10:00:00+07:00");
    const form = await formOf(t, teamId, captain.id);
    expect(await code(captain.mutation(save, form))).toBe("OK");
    expect((await captain.query(current, {}))!.early).toBe(true);
    expect((await captain.query(mine, {}))).toMatchObject({ submissionsOpenEarly: true });
    at("2027-01-07T00:00:00+07:00");
    expect(await code(captain.mutation(save, { ...form, base: 1, links: softwareLinks.slice(0, 2) }))).toBe("CLOSED");
  });

  it("closes at staging's close time when one is set, and ignores a value that is not a date-time", async () => {
    const t = await setup({ LEAGUE_SUBMISSIONS_CLOSES_AT: "2026-12-22T09:00:00+07:00" });
    const { captain, teamId } = await team(t);
    at("2026-12-22T10:00:00+07:00");
    const deadline = Date.parse("2027-01-06T23:59:59.999+07:00");
    const form = await formOf(t, teamId, captain.id);
    for (const value of ["besok", "2026-12-22", "2026-12-22T09:00:00"]) {
      expect(testConfig({ LEAGUE_SUBMISSIONS_CLOSES_AT: value }).leagueSubmissionsClosesAt).toBe(deadline);
    }
    expect(await captain.query(mine, {})).toMatchObject({ submissionsClosesAt: Date.parse("2026-12-22T09:00:00+07:00") });
    const refusal = await captain.mutation(save, form).catch((error) => error);
    expect(refusal).toMatchObject({ code: "CLOSED", message: "Pengumpulan karya sudah ditutup pada Selasa, 22 Desember 2026, 09.00 WIB." });
    expect(await code(captain.action(request, { field: "poster", name: "poster.png", type: "image/png", size: 1000 }))).toBe("CLOSED");
    const later = await setup({ LEAGUE_SUBMISSIONS_CLOSES_AT: "2026-12-22T11:00:00+07:00" });
    const another = await team(later);
    const other = await formOf(later, another.teamId, another.captain.id);
    expect((await another.captain.mutation(save, other)).version).toBe(1);
  });

  it("keeps the category's links as https addresses, drops another category's, and names each one that is wrong", async () => {
    const t = await setup();
    const { captain, mate, teamId } = await team(t);
    const form = await formOf(t, teamId, captain.id);
    await expect(captain.mutation(save, { ...form, links: [{ field: "repositori", url: "https://bitbucket.org/tim/x" }, { field: "video", url: "tidak ada" }, { field: "aplikasi", url: "tim.example.com" }] }))
      .rejects.toMatchObject({ code: "VALIDATION", fields: { repositori: expect.any(String), video: expect.any(String) } });
    expect(await captain.query(current, {})).toMatchObject({ final: null });
    await captain.mutation(save, { ...form, links: [...softwareLinks, { field: "desain", url: "https://figma.com/x" }] });
    expect((await mate.query(current, {}))!.final!.links).toEqual([
      { field: "repositori", url: "https://github.com/tim/proyek" }, { field: "aplikasi", url: "https://tim.example.com/" }, { field: "video", url: "https://youtu.be/abc" }]);
  });

  it("waits for every member's registration documents before handing in, uploaded being enough", async () => {
    const t = await setup();
    const { captain, mate, teamId } = await team(t, "software", true, false);
    const form = await formOf(t, teamId, captain.id);
    expect(await mate.query(current, {})).toMatchObject({ documentsMissing: 6 });
    await expect(captain.mutation(save, form)).rejects.toMatchObject({ code: "DOCUMENTS", message: "Dokumen pendaftaran timmu belum lengkap: 6 dokumen belum diunggah. Unggah dulu di menu Dokumen, lalu kumpulkan karya." });
    await documents(t, teamId, "waiting", ["pelajar", "instagram"]);
    expect(await code(captain.mutation(save, form))).toBe("DOCUMENTS");
    // One asked again still counts as uploaded, so a late "Minta ulang" never locks a team out of Karya.
    await documents(t, teamId, "again", ["twibbon"]);
    expect(await captain.query(current, {})).toMatchObject({ documentsMissing: 0 });
    expect((await captain.mutation(save, form)).version).toBe(1);
  });

  it("calls a team Diterima once it is paid and every member's documents are accepted", async () => {
    const t = await setup();
    const { captain, teamId } = await team(t, "software", true, false);
    const unpaid = await team(t, "uiux", false, false);
    await documents(t, teamId, "accepted", ["pelajar", "instagram"]);
    await documents(t, teamId, "waiting", ["twibbon"]);
    await documents(t, unpaid.teamId, "accepted");
    const standing = async (who: typeof captain) => { const { team } = (await who.query(mine, {})) as { team: { accepted: boolean; documents: { accepted: number; needed: number } } }; return [team.accepted, team.documents.accepted, team.documents.needed]; };
    expect(await standing(captain)).toEqual([false, 4, 6]);
    expect(await standing(unpaid.captain)).toEqual([false, 6, 6]);
    await t.run((db) => db.update(leagueDocuments).set({ review: "accepted" }).where(eq(leagueDocuments.teamId, teamId)));
    expect(await standing(captain)).toEqual([true, 6, 6]);
    expect(await captain.query(mine, {})).toMatchObject({ documentsClosesAt: Date.parse("2027-01-04T23:59:59.999+07:00") });
  });

  it("lets UI/UX Design leave only its separate design system link empty", async () => {
    const t = await setup();
    const { captain, teamId } = await team(t, "uiux");
    const files = await uploads(t, teamId, captain.id, ["proposal", "riwayat", "poster", "orisinalitas"]);
    expect(await code(captain.mutation(save, { base: 0, links: [], files, accepted: true }))).toBe("INCOMPLETE");
    expect(await captain.mutation(save, { base: 0, links: [{ field: "desain", url: "https://www.figma.com/design/abc" }], files, accepted: true })).toMatchObject({ version: 1 });
  });

  it("tells Status Tim when the team handed in, and whether it changed its work since", async () => {
    const t = await setup();
    const { captain, mate, teamId } = await team(t);
    const works = async () => ((await mate.query(mine, {})) as { team: { works: unknown } }).team.works;
    expect(await works()).toEqual({ submittedAt: null, changed: false });
    const form = await formOf(t, teamId, captain.id);
    await captain.mutation(save, form);
    expect(await works()).toEqual({ submittedAt: Date.parse("2026-12-22T10:00:00+07:00"), changed: false });
    at("2026-12-23T08:00:00+07:00");
    await captain.mutation(save, { ...form, base: 1, links: [...softwareLinks.slice(0, 2), { field: "video", url: "https://youtu.be/baru" }] });
    expect(await works()).toEqual({ submittedAt: Date.parse("2026-12-23T08:00:00+07:00"), changed: true });
  });

  it("fills a team's first form from a draft saved before saving became one step, and never writes that table", async () => {
    const t = await setup();
    const { captain, mate, teamId } = await team(t);
    const [proposal] = await uploads(t, teamId, captain.id, ["proposal"]);
    await t.run((db) => db.insert(leagueSubmissions).values({ teamId, season: leagueSeason, revision: 4, links: [{ field: "video", url: "https://youtu.be/lama" }], files: [proposal], updatedAt: 1, updatedBy: captain.id }));
    expect((await mate.query(current, {}))!.draft).toMatchObject({ links: [{ field: "video", url: "https://youtu.be/lama" }], files: [{ field: "proposal", name: "proposal.pdf" }] });
    // Staff list only what is handed in.
    const owner = await account(t, "owner@example.com");
    expect(await owner.query(staffSubmissions, { search: "", track: "all", page: 1, pageSize: 25 })).toMatchObject({ rows: [], all: 0, total: 0 });
    await captain.mutation(save, await formOf(t, teamId, captain.id));
    expect(await mate.query(current, {})).toMatchObject({ draft: null, final: { version: 1 } });
    expect((await t.run((db) => db.select().from(leagueSubmissions))).map((row) => row.revision)).toEqual([4]);
  });
});

describe("Tech League submissions, saved whole", () => {
  const message = (promise: Promise<unknown>) => promise.then(() => "OK", (error) => error.message as string);

  it("hands in the whole form in one save, and only for the captain of a registered team inside the window", async () => {
    const t = await setup();
    const { captain, mate, teamId } = await team(t);
    const files = await uploads(t, teamId, captain.id, softwareFiles);
    const form = { base: 0, links: softwareLinks, files, accepted: true };
    expect(await code(mate.mutation(save, form))).toBe("FORBIDDEN");
    expect(await code(captain.mutation(save, { ...form, accepted: false }))).toBe("VALIDATION");
    const [receipt, retry] = await Promise.all([captain.mutation(save, form), captain.mutation(save, form)]);
    expect(receipt).toEqual(retry);
    expect(await t.run((db) => db.select().from(leagueSubmissionVersions))).toHaveLength(1);
    expect(receipt.receipt).toMatch(receiptPattern);
    const view = await mate.query(current, {});
    expect(view?.final).toMatchObject({ receipt: receipt.receipt, links: [{ field: "repositori", url: "https://github.com/tim/proyek" }, { field: "aplikasi", url: "https://tim.example.com/" }, { field: "video", url: "https://youtu.be/abc" }] });
    expect(view?.final?.files.map((file) => file.field)).toEqual(softwareFiles);
    expect(view?.changed).toBe(false);
    // An unpaid team is told to register first, and the window is the server's.
    const other = await setup();
    const unpaid = await team(other, "software", false);
    expect(await code(unpaid.captain.mutation(save, { ...form, files: [] }))).toBe("NOT_REGISTERED");
    at("2027-01-07T00:00:00+07:00");
    expect(await code(captain.mutation(save, { ...form, base: 1, links: [...softwareLinks.slice(0, 2), { field: "video", url: "https://youtu.be/lain" }] }))).toBe("CLOSED");
  });

  it("refuses a save that would leave the submission incomplete, naming the item, and keeps what was handed in", async () => {
    const t = await setup();
    const { captain, teamId } = await team(t);
    const files = await uploads(t, teamId, captain.id, softwareFiles);
    await captain.mutation(save, { base: 0, links: softwareLinks, files, accepted: true });
    const before = await captain.query(current, {});
    expect(await message(captain.mutation(save, { base: 1, links: softwareLinks, files: files.filter((file) => file.field !== "poster"), accepted: true }))).toBe("Belum lengkap: Poster karya.");
    expect(await message(captain.mutation(save, { base: 1, links: softwareLinks.slice(0, 2), files, accepted: true }))).toBe("Belum lengkap: Tautan video demonstrasi.");
    const bad = captain.mutation(save, { base: 1, links: [...softwareLinks.slice(0, 2), { field: "video", url: "bukan tautan" }], files, accepted: true });
    await expect(bad).rejects.toMatchObject({ code: "VALIDATION", fields: { video: expect.any(String) } });
    // The same file in two items, by its hash.
    const twin = await uploads(t, teamId, captain.id, ["proposal", "orisinalitas"], "a".repeat(64));
    expect(await code(captain.mutation(save, { base: 1, links: softwareLinks, files: [...twin, files[1]], accepted: true }))).toBe("DUPLICATE");
    expect(await captain.query(current, {})).toEqual(before);
  });

  it("takes only the team's own stored upload for the item it was uploaded to", async () => {
    const t = await setup();
    const { captain, teamId } = await team(t);
    const files = await uploads(t, teamId, captain.id, softwareFiles);
    const swapped = [{ field: "proposal", uploadId: files[1].uploadId }, files[1], files[2]];
    expect(await message(captain.mutation(save, { base: 0, links: softwareLinks, files: swapped, accepted: true }))).toBe("Berkas Proposal Teknis tidak ditemukan. Unggah ulang berkasnya.");
    const pending = await t.run(async (db) => { await db.update(leagueUploads).set({ status: "pending" }).where(eq(leagueUploads.id, files[0].uploadId)); return files; });
    expect(await code(captain.mutation(save, { base: 0, links: softwareLinks, files: pending, accepted: true }))).toBe("VALIDATION");
    const elsewhere = await t.run(async (db) => {
      const [{ id: id }] = await db.insert(leagueTeams).values({ season: leagueSeason, name: "Tim Lain", track: "software", code: "P4R8T2WB", inviteToken: "INVITE24", captainId: "x", createdBy: "x", createdAt: 1, updatedAt: 1 }).returning({ id: leagueTeams.id });
      await db.update(leagueUploads).set({ status: "stored", teamId: id }).where(eq(leagueUploads.id, files[0].uploadId));
      return files;
    });
    expect(await code(captain.mutation(save, { base: 0, links: softwareLinks, files: elsewhere, accepted: true }))).toBe("VALIDATION");
  });

  it("replaces the submission on a later save, records each one for staff, and says only that it changed", async () => {
    const t = await setup();
    const { captain, mate, teamId } = await team(t);
    const files = await uploads(t, teamId, captain.id, softwareFiles);
    const first = await captain.mutation(save, { base: 0, links: softwareLinks, files, accepted: true });
    at("2026-12-23T09:00:00+07:00");
    const [poster] = await uploads(t, teamId, captain.id, ["poster"]);
    const edited = { base: 1, links: softwareLinks, files: [files[0], poster, files[2]], accepted: true };
    const second = await captain.mutation(save, edited);
    expect(second.receipt).not.toBe(first.receipt);
    const view = await mate.query(current, {});
    expect(view).toMatchObject({ changed: true, final: { receipt: second.receipt, submittedAt: Date.parse("2026-12-23T09:00:00+07:00") } });
    expect(view?.final?.files.find((file) => file.field === "poster")?.uploadId).toBe(poster.uploadId);
    // A retry of the same save returns the receipt already given and writes nothing, also after the deadline.
    expect(await captain.mutation(save, edited)).toEqual(second);
    at("2027-01-07T00:00:00+07:00");
    expect(await captain.mutation(save, edited)).toEqual(second);
    expect(await t.run((db) => db.select().from(leagueSubmissionVersions))).toHaveLength(2);
    expect((await t.run((db) => db.select().from(leagueTeams).where(eq(leagueTeams.id, teamId)).then(([row]) => row)))?.submittedAt).toBe(Date.parse("2026-12-23T09:00:00+07:00"));
  });

  it("refuses a save from a form opened on an older submission", async () => {
    const t = await setup();
    const { captain, teamId } = await team(t);
    const files = await uploads(t, teamId, captain.id, softwareFiles);
    await captain.mutation(save, { base: 0, links: softwareLinks, files, accepted: true });
    const other = [...softwareLinks.slice(0, 2), { field: "video", url: "https://youtu.be/kedua" }];
    await captain.mutation(save, { base: 1, links: other, files, accepted: true });
    const stale = captain.mutation(save, { base: 1, links: [...softwareLinks.slice(0, 2), { field: "video", url: "https://youtu.be/ketiga" }], files, accepted: true });
    await expect(stale).rejects.toMatchObject({ code: "CONFLICT", message: "Karya timmu diubah dari perangkat lain; muat ulang halaman ini, lalu ubah lagi." });
    expect((await captain.query(current, {}))?.final?.links[2].url).toBe("https://youtu.be/kedua");
  });

  it("waits for the registration documents, limits saves per hour, and stops a withdrawn team", async () => {
    const t = await setup();
    const { captain, teamId } = await team(t, "software", true, false);
    const files = await uploads(t, teamId, captain.id, softwareFiles);
    const form = (base: number, n: number) => ({ base, links: [...softwareLinks.slice(0, 2), { field: "video", url: `https://youtu.be/v${n}` }], files, accepted: true });
    expect(await code(captain.mutation(save, form(0, 0)))).toBe("DOCUMENTS");
    await documents(t, teamId);
    for (let n = 0; n < submissionLimits.submitsPerHour; n += 1) await captain.mutation(save, form(n, n));
    expect(await code(captain.mutation(save, form(submissionLimits.submitsPerHour, 99)))).toBe("RATE_LIMITED");
    await t.run((db) => db.update(leagueTeams).set({ withdrawnAt: Date.now() }).where(eq(leagueTeams.id, teamId)));
    expect(await code(captain.mutation(save, form(submissionLimits.submitsPerHour, 100)))).toBe("WITHDRAWN");
  });

  it("shows staff the current submission and the earlier saves behind it", async () => {
    const t = await setup();
    const { captain, teamId } = await team(t);
    const files = await uploads(t, teamId, captain.id, softwareFiles);
    const first = await captain.mutation(save, { base: 0, links: softwareLinks, files, accepted: true });
    const second = await captain.mutation(save, { base: 1, links: [...softwareLinks.slice(0, 2), { field: "video", url: "https://youtu.be/baru" }], files, accepted: true });
    const staff = await account(t, "owner@example.com");
    const { rows } = await staff.query(staffSubmissions, { search: "", track: "all", page: 1, pageSize: 25 });
    expect(rows[0]).toMatchObject({ name: "Tim software", code: "K7M2Q9XA", final: { receipt: second.receipt }, history: [{ receipt: first.receipt, links: expect.arrayContaining([{ field: "video", url: "https://youtu.be/abc" }]) }] });
  });

  it("gives staff a page of the teams that handed in, latest first, by track and by name or code (#787)", async () => {
    const t = await setup();
    const staff = await account(t, "owner@example.com");
    const member = await account(t, "member@example.com");
    const now = Date.now();
    await t.run(async (db) => {
      // Hours after now each team last saved; Tim Fajar has handed in nothing.
      const teams = [["Tim Hujan", "HUJAN234", "software", 3], ["Tim Pelangi", "PELANGI2", "uiux", 1], ["Tim Senja", "SENJA234", "software", 2], ["Tim Fajar", "FAJAR234", "software", null]] as const;
      for (const [name, code, track, hours] of teams) {
        const [{ id: teamId }] = await db.insert(leagueTeams).values({ season: leagueSeason, name, track, code, inviteToken: `I${code}`, captainId: staff.id, createdBy: staff.id, createdAt: now, updatedAt: now }).returning({ id: leagueTeams.id });
        if (hours === null) continue;
        const submittedAt = now + hours * 3_600_000;
        for (const version of [1, 2]) await db.insert(leagueSubmissionVersions).values({ teamId, season: leagueSeason, track, version, draftRevision: 0, receipt: `KR${version}${code}`, links: [], files: [], submittedAt: submittedAt - (2 - version), submittedBy: staff.id, guidebookAccepted: true });
        await db.update(leagueTeams).set({ submittedAt }).where(eq(leagueTeams.id, teamId));
      }
    });
    const list = { search: "", track: "all", page: 1, pageSize: 2 };
    const page = (args: Partial<typeof list>) => staff.query(staffSubmissions, { ...list, ...args });
    const names = (result: { rows: { name: string }[] }) => result.rows.map((row) => row.name);
    const first = await page({});
    expect(first).toMatchObject({ all: 3, total: 3, page: 1, pageSize: 2, pageCount: 2 });
    expect(names(first)).toEqual(["Tim Hujan", "Tim Senja"]);
    expect(first.rows[0]).toMatchObject({ code: "HUJAN234", final: { receipt: "KR2HUJAN234", submittedBy: "Nama owner" }, history: [{ receipt: "KR1HUJAN234" }] });
    expect(names(await page({ page: 2 }))).toEqual(["Tim Pelangi"]);
    // A page past the end comes back as the last one, and a page size outside 1–100 is kept inside it.
    expect(await page({ page: 9 })).toMatchObject({ page: 2, pageCount: 2, rows: [{ name: "Tim Pelangi" }] });
    expect(await page({ pageSize: 500 })).toMatchObject({ pageSize: 100, pageCount: 1 });
    // The track and the search narrow the list before the page is cut; `all` still counts every team that handed in.
    expect(await page({ track: "software", page: 2 })).toMatchObject({ all: 3, total: 2, page: 1, pageCount: 1, rows: [{ name: "Tim Hujan" }, { name: "Tim Senja" }] });
    expect(names(await page({ search: "senja2" }))).toEqual(["Tim Senja"]);
    expect(names(await page({ search: "pelangi" }))).toEqual(["Tim Pelangi"]);
    expect(await page({ track: "uiux", search: "hujan" })).toMatchObject({ all: 3, total: 0, rows: [], page: 1, pageCount: 1 });
    // A member without "Lihat Tech League" is refused.
    expect(await code(member.query(staffSubmissions, list))).toBe("FORBIDDEN");
  });
});
