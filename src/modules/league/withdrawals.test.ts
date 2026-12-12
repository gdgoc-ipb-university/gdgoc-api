import { eq } from "drizzle-orm";
import { mine } from "./mine";
import { teams } from "./staff";
import { save } from "./submissions";
import { decide, staffList } from "./decisions";
import { describe, it, expect, setSystemTime } from "bun:test";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import type { ApiTest as Test } from "../../../test/api";
import { testConfig } from "../../../test/config";
import { leaguePaymentLog, leagueDocuments, leagueWithdrawals, accessLog, leagueTeamMembers, leagueTeams, leaguePayments } from "../../db/schema";
import { jobHandlers } from "../../jobs/handlers";
import { account, type Account } from "./teams.testing";
import { fileTests, code, put } from "./files.testing";
import { handOver, leave } from "./manage";
import { withdrawalDownload } from "./downloads";
import { current, request, confirm, cancel } from "./withdrawals";

const { setup, store } = fileTests("2026-12-20T10:00:00+07:00");

async function settle(t: Test) {
  const config = testConfig({ ...store().env, LEAGUE_SUBMISSIONS_BUCKET: "league-submissions" });
  for (const data of await t.sent("leagueDocuments.purge")) {
    await jobHandlers["leagueDocuments.purge"]!({ db: t.database.db, config, signal: new AbortController().signal }, data);
  }
}

/** A team of a captain and two teammates: paid (so locked) unless `paid` is false. */
async function team(t: Test, { tag = "a", paid = true } = {}) {
  const people = [await account(t, `kapten-${tag}@example.com`), await account(t, `bima-${tag}@example.com`), await account(t, `citra-${tag}@example.com`)];
  const now = Date.now();
  const teamId = await t.run(async (db) => {
    const [{ id: id }] = await db.insert(leagueTeams).values({ season: leagueSeason, name: `Tim ${tag}`, track: "software", code: `K7M2Q9X${tag.toUpperCase()}`, inviteToken: `INVITE2${tag}`, captainId: people[0].id, createdBy: people[0].id, createdAt: now, updatedAt: now }).returning({ id: leagueTeams.id });
    for (const owner of people) await db.insert(leagueTeamMembers).values({ teamId: id, season: leagueSeason, ownerId: owner.id, joinedAt: now + people.indexOf(owner) });
    if (paid) await db.insert(leaguePayments).values({ teamId: id, season: leagueSeason, reference: `TL${tag}23456789ABCDEFGH`, status: "paid", method: "qris", amount: 79000, wave: "regular", startedBy: people[0].id, createdAt: now, updatedAt: now, paidAt: now });
    return id;
  });
  const [captain, bima, citra] = people;
  return { captain, bima, citra, teamId };
}
const pdf = (size = 4096) => { const bytes = new Uint8Array(size).fill(0x20); bytes.set([0x25, 0x50, 0x44, 0x46, 0x2d]); return bytes; };
const statement = (kind: "member" | "team", extra: object = {}) => ({ kind, name: "pernyataan.pdf", type: "application/pdf", size: 4096, ...extra });
/** One finished request by `who`. */
async function ask(who: Account, kind: "member" | "team", bytes = pdf()) {
  const { url, withdrawalId } = await who.action(request, statement(kind, { size: bytes.length }));
  await put(url, bytes);
  expect(await who.action(confirm, { withdrawalId })).toEqual({});
  return { url, withdrawalId: withdrawalId as string };
}
describe("Tech League withdrawals", () => {
  it("takes a member's signed statement under the team's code, and the request then waits for staff", async () => {
    const t = await setup();
    const { captain, bima, citra } = await team(t);
    const { url, withdrawalId } = await ask(bima, "member");
    expect(decodeURIComponent(new URL(url).pathname)).toMatch(/^\/league-submissions\/2026-27\/K7M2Q9XA\/pengunduran\/anggota\/[0-9a-f-]{36}\.pdf$/);
    // The one who asked sees the request and its file; teammates do not see a member's request.
    expect(await bima.query(current, {})).toMatchObject({ locked: true, captain: false, withdrawnAt: null, member: { id: withdrawalId, state: "waiting", own: true, file: { name: "pernyataan.pdf", size: 4096 } }, team: null });
    expect(await citra.query(current, {})).toMatchObject({ member: null, team: null });
    expect(await captain.query(current, {})).toMatchObject({ captain: true, member: null });
    // Asking does not take the member out: that waits for staff.
    expect(await t.run((db) => db.select().from(leagueTeamMembers))).toHaveLength(3);
    // One waiting request at a time, and only its owner opens the statement.
    expect(await code(bima.action(request, statement("member")))).toBe("OPEN");
    expect(new URL(await bima.mutation(withdrawalDownload, { withdrawalId })).searchParams.get("X-Amz-Expires")).toBe("300");
    expect(await code(captain.mutation(withdrawalDownload, { withdrawalId }))).toBe("NOT_FOUND");
  });

  it("is for a locked team: the captain hands over first, only the captain withdraws the team, and an unregistered team just leaves", async () => {
    const t = await setup();
    const { captain, bima } = await team(t);
    expect(await code(captain.action(request, statement("member")))).toBe("CAPTAIN");
    expect(await code(bima.action(request, statement("team")))).toBe("FORBIDDEN");
    expect(await code(bima.mutation(leave, {}))).toBe("LOCKED");
    const loose = await team(t, { tag: "b", paid: false });
    expect(await loose.bima.query(current, {})).toMatchObject({ locked: false });
    expect(await code(loose.bima.action(request, statement("member")))).toBe("NOT_LOCKED");
    await loose.bima.mutation(leave, {});
    expect(await loose.bima.query(current, {})).toBeNull();
  });

  it("takes only a PDF up to 2 MB, by its bytes, and needs the bucket", async () => {
    const t = await setup();
    const { bima } = await team(t);
    expect(await code(bima.action(request, statement("member", { type: "image/png", name: "surat.png" })))).toBe("VALIDATION");
    expect(await code(bima.action(request, statement("member", { size: 2 * 1024 * 1024 + 1 })))).toBe("VALIDATION");
    // A picture renamed to .pdf is refused once the server reads it, and no request exists.
    const { url, withdrawalId } = await bima.action(request, statement("member"));
    const fake = new Uint8Array(4096).fill(0x20); fake.set([0x89, 0x50, 0x4e, 0x47]);
    await put(url, fake);
    expect((await bima.action(confirm, { withdrawalId })).error).toContain("bukan PDF");
    expect(await bima.query(current, {})).toMatchObject({ member: null });
    const off = await team(await setup({ LEAGUE_SUBMISSIONS_BUCKET: "" }));
    expect(await off.bima.query(current, {})).toMatchObject({ uploadsReady: false });
    expect(await code(off.bima.action(request, statement("member")))).toBe("UPLOADS_OFF");
  });

  it("lets the one who asked take a waiting request back, which deletes the statement", async () => {
    const t = await setup();
    const { captain, bima, citra } = await team(t);
    const { url, withdrawalId } = await ask(captain, "team");
    // Every member sees that the team asked to withdraw, and who asked; the file is the captain's.
    expect(await citra.query(current, {})).toMatchObject({ team: { state: "waiting", own: false, file: null, by: "Nama kapten-a" } });
    expect(await code(bima.mutation(cancel, { withdrawalId }))).toBe("NOT_FOUND");
    await captain.mutation(cancel, { withdrawalId });
    await settle(t);
    expect(store().objects.has(decodeURIComponent(new URL(url).pathname.slice("/league-submissions/".length)))).toBe(false);
    expect(await captain.query(current, {})).toMatchObject({ team: null });
    // Taken back, the captain may ask again.
    await ask(captain, "team");
    await settle(t);
  });

});

/** Every team on one page of the staff list (`leagueStaff.teams`, #684). */
const allTeams = { search: "", track: "all", standing: "all" as const, registration: "all" as const, page: 1, pageSize: 100 };
/** Every request on one page of the staff list (#787). */
const allRequests = { search: "", state: "all" as const, page: 1, pageSize: 100 };
const staff = (t: Test) => account(t, "owner@example.com");

describe("Withdrawal decisions", () => {
  const documentFor = (t: Test, teamId: string, ownerId: string) => t.run((db) => db.insert(leagueDocuments).values({
    teamId, season: leagueSeason, ownerId, kind: "pelajar", format: "jpg", key: `2026-27/K7M2Q9XA/dokumen/${ownerId}/pelajar/x.jpg`, name: "ktm.jpg", type: "image/jpeg", size: 2048, status: "stored", review: "waiting", sha256: "a".repeat(64), createdBy: ownerId, createdAt: Date.now(), checkedAt: Date.now(),
  }));

  it("lets staff confirm a member's request, which takes them out of the team with their documents, and logs it", async () => {
    const t = await setup();
    const { captain, bima, citra, teamId } = await team(t);
    await documentFor(t, teamId, bima.id);
    const { withdrawalId } = await ask(bima, "member");
    const owner = await staff(t);
    // Only staff see the list, decide and open the statement; opening it is logged under the team's code.
    expect(await code(captain.query(staffList, allRequests))).not.toBe("OK");
    expect(await code(citra.mutation(decide, { withdrawalId, decision: "confirmed" }))).not.toBe("OK");
    expect((await owner.query(staffList, allRequests)).rows).toMatchObject([{ id: withdrawalId, kind: "member", state: "waiting", member: "Nama bima-a", team: { name: "Tim a", code: "K7M2Q9XA", paid: true, members: 3 } }]);
    expect(new URL(await owner.mutation(withdrawalDownload, { withdrawalId })).searchParams.get("response-content-disposition")).toContain("K7M2Q9XA_PENGUNDURAN-ANGGOTA_Nama-bima-a.pdf");
    await owner.mutation(decide, { withdrawalId, decision: "confirmed" });
    await settle(t);
    // Bima is out, the documents went with them, and the team keeps its captain.
    expect((await t.run((db) => db.select().from(leagueTeamMembers))).map((row) => row.ownerId).sort()).toEqual([captain.id, citra.id].sort());
    expect(await t.run((db) => db.select().from(leagueDocuments))).toEqual([]);
    expect(await t.sent("leagueDocuments.purge")).toContainEqual({ trigger: "job", keys: [`2026-27/K7M2Q9XA/dokumen/${bima.id}/pelajar/x.jpg`] });
    expect(await bima.query(current, {})).toBeNull();
    expect((await t.run((db) => db.select().from(leagueTeams).where(eq(leagueTeams.id, teamId)).then(([row]) => row)))!.captainId).toBe(captain.id);
    // Decided once: a second decision is refused, and the one who asked can no longer take it back.
    expect(await code(owner.mutation(decide, { withdrawalId, decision: "refused", reason: "Terlambat." }))).toBe("DECIDED");
    expect(await code(bima.mutation(cancel, { withdrawalId }))).toBe("DECIDED");
    expect((await t.run((db) => db.select().from(accessLog))).map((row) => [row.change, row.actorId, row.targetId, row.from, row.to])).toEqual([
      ["leagueWithdrawalDownload", owner.id, bima.id, "Pengunduran diri anggota · Nama bima-a, tim “Tim a”", "K7M2Q9XA_PENGUNDURAN-ANGGOTA_Nama-bima-a.pdf"],
      ["leagueWithdrawalDecision", owner.id, bima.id, "Pengunduran diri anggota · Nama bima-a, tim “Tim a”", "confirmed"],
    ]);
  });

  it("gives staff a page of requests by state, found by team, code or name, with counts after the search (#787)", async () => {
    const t = await setup();
    const asked: string[] = [];
    for (const tag of ["a", "b", "c"]) asked.push((await ask((await team(t, { tag })).bima, "member")).withdrawalId);
    // Asked a minute apart, team a first.
    await t.run(async (db) => { for (const [index, id] of asked.entries()) await db.update(leagueWithdrawals).set({ checkedAt: Date.now() + index * 60_000 }).where(eq(leagueWithdrawals.id, id)); });
    const owner = await staff(t);
    await owner.mutation(decide, { withdrawalId: asked[1], decision: "refused", reason: "Surat belum ditandatangani." });
    const list = { search: "", state: "all" as "all" | "waiting" | "confirmed" | "refused", page: 1, pageSize: 2 };
    const page = (args: Partial<typeof list>) => owner.query(staffList, { ...list, ...args });
    const ids = (result: { rows: { id: string }[] }) => result.rows.map((row) => row.id);
    // The waiting ones first, the oldest at the top, then the decided ones.
    const first = await page({});
    expect(first).toMatchObject({ requests: 3, waiting: 2, counts: { all: 3, waiting: 2, confirmed: 0, refused: 1 }, total: 3, page: 1, pageSize: 2, pageCount: 2 });
    expect(ids(first)).toEqual([asked[0], asked[2]]);
    expect(await page({ page: 2 })).toMatchObject({ page: 2, rows: [{ id: asked[1], state: "refused", decidedBy: "Nama owner", team: { name: "Tim b", members: 3, paid: true } }] });
    // A page past the end comes back as the last one.
    expect(await page({ page: 7 })).toMatchObject({ page: 2, pageCount: 2 });
    expect(await page({ state: "waiting", page: 2 })).toMatchObject({ total: 2, page: 1, pageCount: 1 });
    // The search narrows before the page is cut and the counts follow it; `requests` and `waiting` do not.
    expect(await page({ search: "Tim c" })).toMatchObject({ requests: 3, waiting: 2, total: 1, counts: { all: 1, waiting: 1, refused: 0 }, rows: [{ id: asked[2] }] });
    expect(ids(await page({ search: "k7m2q9xb" }))).toEqual([asked[1]]);
    expect(await page({ search: "bima-a" })).toMatchObject({ rows: [{ id: asked[0], member: "Nama bima-a" }] });
    expect(await page({ state: "refused", search: "bima-a" })).toMatchObject({ total: 0, rows: [], counts: { all: 1, refused: 0 } });
    // A member without "Putuskan pengunduran diri" is refused.
    const member = await account(t, "member@example.com");
    expect(await code(member.query(staffList, list))).toBe("FORBIDDEN");
  });

  it("refuses with a reason the one who asked reads, and they may ask again", async () => {
    const t = await setup();
    const { bima } = await team(t);
    const { withdrawalId } = await ask(bima, "member");
    const owner = await staff(t);
    expect(await code(owner.mutation(decide, { withdrawalId, decision: "refused", reason: "  " }))).toBe("VALIDATION");
    expect(await code(owner.mutation(decide, { withdrawalId, decision: "refused", reason: "x".repeat(301) }))).toBe("VALIDATION");
    await owner.mutation(decide, { withdrawalId, decision: "refused", reason: "Surat belum   ditandatangani." });
    expect(await bima.query(current, {})).toMatchObject({ member: { state: "refused", reason: "Surat belum ditandatangani." } });
    expect(await t.run((db) => db.select().from(leagueTeamMembers))).toHaveLength(3);
    const again = await ask(bima, "member");
    expect(await bima.query(current, {})).toMatchObject({ member: { id: again.withdrawalId, state: "waiting" } });
    expect((await owner.query(staffList, allRequests)).rows.map((row) => row.state)).toEqual(["waiting", "refused"]);
  });

  it("marks a team withdrawn on confirm: it keeps its record, cannot hand in works, and is not Diterima", async () => {
    const t = await setup();
    const { captain, bima, teamId } = await team(t);
    const member = await ask(bima, "member");
    const { withdrawalId } = await ask(captain, "team");
    const owner = await staff(t);
    await owner.mutation(decide, { withdrawalId, decision: "confirmed" });
    const kept = (await t.run((db) => db.select().from(leagueTeams).where(eq(leagueTeams.id, teamId)).then(([row]) => row)))!;
    expect(kept.withdrawnAt).toBe(Date.now());
    expect(await t.sent("discordRoles.syncOwner")).toHaveLength(3);
    expect(await t.run((db) => db.select().from(leaguePaymentLog))).toMatchObject([{ teamId, kind: "withdrawn", actorId: owner.id }]);
    expect(await t.run((db) => db.select().from(leagueTeamMembers))).toHaveLength(3);
    // The member's own waiting request closes with the team's.
    expect((await t.run((db) => db.select().from(leagueWithdrawals).where(eq(leagueWithdrawals.id, member.withdrawalId)).then(([row]) => row)))!.state).toBe("cancelled");
    const status = await bima.query(mine, {});
    expect(status.eligible && status.team).toMatchObject({ withdrawnAt: kept.withdrawnAt, accepted: false });
    expect((await owner.query(teams, allTeams)).rows.find((row) => row.id === teamId)).toMatchObject({ withdrawnAt: kept.withdrawnAt });
    setSystemTime(Date.parse("2026-12-22T10:00:00+07:00"));
    expect(await code(captain.mutation(save, { base: 0, links: [], files: [], accepted: true }))).toBe("WITHDRAWN");
    expect(await code(captain.action(request, statement("team")))).toBe("WITHDRAWN");
  });

  it("keeps staff from deciding on their own team's request", async () => {
    const t = await setup({ APPRECIATION_ADMIN_EMAILS: "kapten-a@example.com" });
    const { captain, bima, teamId } = await team(t);
    const { withdrawalId } = await ask(bima, "member");
    expect(await code(captain.mutation(decide, { withdrawalId, decision: "confirmed" }))).toBe("FORBIDDEN");
    expect((await t.run((db) => db.select().from(leagueTeams).where(eq(leagueTeams.id, teamId)).then(([row]) => row)))!.withdrawnAt).toBeNull();
  });
});

describe("a captain's request to remove a member of a registered team (#672, D28)", () => {
  const rowOf = async (t: Test, ownerId: string) => (await t.run((db) => db.select().from(leagueTeamMembers).where(eq(leagueTeamMembers.ownerId, ownerId)).then(([row]) => row)))!.id;
  const removal = (memberId: string, reason = "Tidak pernah ikut mengerjakan karya.") => statement("member", { kind: "removal", memberId, reason });
  async function askRemoval(captain: Account, memberId: string, reason?: string) {
    const { url, withdrawalId } = await captain.action(request, removal(memberId, reason));
    await put(url, pdf());
    expect(await captain.action(confirm, { withdrawalId })).toEqual({});
    return { url, withdrawalId: withdrawalId as string };
  }

  it("takes the captain's reason and statement, shows it waiting to the captain and the member, and pins it for staff", async () => {
    const t = await setup();
    const { captain, bima, citra, teamId } = await team(t);
    const bimaRow = await rowOf(t, bima.id);
    expect(await code(citra.action(request, removal(bimaRow)))).toBe("FORBIDDEN");
    expect(await code(captain.action(request, removal(bimaRow, "  ")))).toBe("VALIDATION");
    expect(await code(captain.action(request, removal(bimaRow, "x".repeat(301))))).toBe("VALIDATION");
    expect(await code(captain.action(request, removal(await rowOf(t, captain.id))))).toBe("NOT_FOUND");
    const { withdrawalId } = await askRemoval(captain, bimaRow);
    expect(await code(captain.action(request, removal(bimaRow)))).toBe("OPEN");

    // Asking changes nothing yet: Bima stays until staff confirm.
    expect(await t.run((db) => db.select().from(leagueTeamMembers).where(eq(leagueTeamMembers.teamId, teamId)))).toHaveLength(3);
    expect((await captain.query(current, {}))!.removals).toMatchObject([
      { id: withdrawalId, state: "waiting", member: "Nama bima-a", memberId: bimaRow, captainReason: "Tidak pernah ikut mengerjakan karya.", own: true, file: { name: "pernyataan.pdf" } },
    ]);
    expect((await bima.query(current, {}))!.removals).toMatchObject([{ state: "waiting", member: "Nama bima-a", captainReason: null, file: null }]);
    expect((await citra.query(current, {}))!.removals).toEqual([]);

    const owner = await staff(t);
    expect((await owner.query(teams, allTeams)).rows.find((row) => row.id === teamId)!.pendingRemovals).toEqual([{
      withdrawalId, ownerId: bima.id, member: "Nama bima-a", captain: "Nama kapten-a", reason: "Tidak pernah ikut mengerjakan karya.", askedAt: Date.now(), file: { name: "pernyataan.pdf", size: 4096 },
    }]);
    expect((await owner.query(staffList, allRequests)).rows).toMatchObject([{ id: withdrawalId, kind: "removal", state: "waiting", member: "Nama kapten-a", target: "Nama bima-a", captainReason: "Tidak pernah ikut mengerjakan karya." }]);
  });

  it("takes the member out once staff confirm, as the captain's own removal does, and unpins the team", async () => {
    const t = await setup();
    const { captain, bima, teamId } = await team(t);
    const { withdrawalId } = await askRemoval(captain, await rowOf(t, bima.id));
    const owner = await staff(t);
    await owner.mutation(decide, { withdrawalId, decision: "confirmed" });
    expect(await bima.query(mine, {})).toMatchObject({ team: null, removal: { teamName: "Tim a", captainName: "Nama kapten-a", at: Date.now() } });
    const kept = (await t.run((db) => db.select().from(leagueTeams).where(eq(leagueTeams.id, teamId)).then(([row]) => row)))!;
    expect(kept.inviteToken).not.toBe("INVITE2a");
    expect(kept.captainId).toBe(captain.id);
    expect((await owner.query(teams, allTeams)).rows.find((row) => row.id === teamId)!.pendingRemovals).toEqual([]);
    expect((await owner.query(staffList, allRequests)).rows).toMatchObject([{ id: withdrawalId, state: "confirmed", decidedBy: "Nama owner" }]);
  });

  it("shows a more recent refusal before an older waiting removal", async () => {
    const t = await setup();
    const { captain, bima, citra } = await team(t);
    const older = await askRemoval(captain, await rowOf(t, bima.id));
    setSystemTime(Date.now() + 1000);
    const newer = await askRemoval(captain, await rowOf(t, citra.id));
    await (await staff(t)).mutation(decide, { withdrawalId: newer.withdrawalId, decision: "refused", reason: "Tidak lengkap." });
    expect((await captain.query(current, {}))!.removals.map((row) => row.id)).toEqual([newer.withdrawalId, older.withdrawalId]);
  });

  it("changes nothing when staff refuse, tells the captain why, and lets the captain take a request back", async () => {
    const t = await setup();
    const { captain, bima, citra, teamId } = await team(t);
    const bimaRow = await rowOf(t, bima.id);
    const { withdrawalId } = await askRemoval(captain, bimaRow);
    const owner = await staff(t);
    await owner.mutation(decide, { withdrawalId, decision: "refused", reason: "Surat belum ditandatangani." });
    expect(await t.run((db) => db.select().from(leagueTeamMembers).where(eq(leagueTeamMembers.teamId, teamId)))).toHaveLength(3);
    expect((await t.run((db) => db.select().from(leagueTeams).where(eq(leagueTeams.id, teamId)).then(([row]) => row)))!.inviteToken).toBe("INVITE2a");
    expect((await captain.query(current, {}))!.removals).toMatchObject([{ state: "refused", reason: "Surat belum ditandatangani.", member: "Nama bima-a" }]);
    // The member sees nothing once it is refused.
    expect((await bima.query(current, {}))!.removals).toEqual([]);

    const again = await askRemoval(captain, await rowOf(t, citra.id));
    await captain.mutation(cancel, { withdrawalId: again.withdrawalId });
    await settle(t);
    expect(store().objects.has(decodeURIComponent(new URL(again.url).pathname.slice("/league-submissions/".length)))).toBe(false);
  });

  it("is for registered teams only, waits on a member's own request, and goes stale when the member or the captain changes", async () => {
    const t = await setup();
    const open = await team(t, { tag: "b", paid: false });
    expect(await code(open.captain.action(request, removal(await rowOf(t, open.bima.id))))).toBe("NOT_LOCKED");

    const { captain, bima, citra } = await team(t);
    const own = await ask(bima, "member");
    expect(await code(captain.action(request, removal(await rowOf(t, bima.id))))).toBe("OPEN");
    // Confirming one request about a member closes any other about them.
    const owner = await staff(t);
    const removeCitra = await askRemoval(captain, await rowOf(t, citra.id));
    await ask(citra, "member");
    await owner.mutation(decide, { withdrawalId: removeCitra.withdrawalId, decision: "confirmed" });
    expect((await owner.query(staffList, allRequests)).rows.filter((row) => row.state === "waiting").map((row) => row.id)).toEqual([own.withdrawalId]);

    // A request from someone who handed the captaincy over is stale.
    await owner.mutation(decide, { withdrawalId: own.withdrawalId, decision: "refused", reason: "Diganti kapten." });
    const stale = await askRemoval(captain, await rowOf(t, bima.id));
    await captain.mutation(handOver, { memberId: await rowOf(t, bima.id) });
    expect(await code(owner.mutation(decide, { withdrawalId: stale.withdrawalId, decision: "confirmed" }))).toBe("STALE");
  });
});

it("publishes only query names and topics when a request starts waiting", async () => {
  const t = await setup();
  const { bima, teamId } = await team(t);
  const notices: string[] = [];
  const listener = await t.database.db.$client.listen("live", (body) => { notices.push(body); });
  try {
    await ask(bima, "member");
    for (let i = 0; notices.length < 3 && i < 100; i++) await Bun.sleep(10);
    expect(notices.map((body) => JSON.parse(body))).toEqual([
      { topic: `team:${teamId}`, queries: ["league.mine", "leagueWithdrawals.current", "leagueDocuments.current", "leagueSubmissions.current"] },
      { topic: "staff:withdrawals", queries: ["leagueWithdrawals.staffList", "leagueStaff.teams", "leagueStaff.summary"] },
      { topic: "staff:documents", queries: ["leagueDocuments.reviewTeams", "leagueDocuments.reviewTeam"] },
    ]);
  } finally {
    await listener.unlisten();
  }
});
