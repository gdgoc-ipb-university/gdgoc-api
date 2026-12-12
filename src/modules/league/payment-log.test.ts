import { noLogFilters } from "../../../packages/shared/src/lib/league-payment-log";
import { scanCap, teams, events as eventList, timeline } from "./payment-reads";
import { summary } from "./staff";
import { account } from "./teams.testing";
import { beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import type { ApiTest as Test } from "../../../test/api";
import { accessLog, leaguePaymentEvents, leaguePayments, leaguePaymentLog, leaguePaymentLogTeams, leagueTeams, leagueTeamMembers, leagueWithdrawals } from "../../db/schema";
import { backfill as rebuildLog, maskVa } from "./payment-log";
import { leagueTests } from "./teams.testing";

const minute = 60_000, day = 86_400_000;
const now = Date.parse("2026-12-09T20:00:00+07:00");

const setup = leagueTests();
beforeEach(() => setSystemTime(now));

type Attempt = Partial<typeof leaguePayments.$inferInsert> & Pick<typeof leaguePayments.$inferInsert, "status">;
/** A team with "Daftar"'s lock a day ago, and its attempts as stored before the log. */
async function team(t: Test, name: string, attempts: Attempt[] = [], { withdrawn = false } = {}) {
  return t.run(async (db) => {
    const lockedAt = now - day;
    const [{ id: teamId }] = await db.insert(leagueTeams).values({
      season: leagueSeason, name, track: "software", code: name.toUpperCase().slice(0, 6), inviteToken: name, captainId: `captain-${name}`, createdBy: `captain-${name}`, createdAt: lockedAt, updatedAt: lockedAt,
      registrationLock: { wave: "early", price: 69000, payBy: lockedAt + 3 * day, lockedAt, lockedBy: `captain-${name}`, termsAcceptedAt: lockedAt },
      ...(withdrawn ? { withdrawnAt: now - minute } : {}),
    }).returning({ id: leagueTeams.id });
    await db.insert(leagueTeamMembers).values({ teamId, season: leagueSeason, ownerId: `captain-${name}`, joinedAt: lockedAt });
    const ids: string[] = [];
    for (const [index, attempt] of attempts.entries()) {
      const createdAt = lockedAt + (index + 1) * 10 * minute;
      ids.push(await db.insert(leaguePayments).values({
        teamId, season: leagueSeason, reference: `TL${name}${index}`, method: "qris", amount: 71281, price: 69000, fee: 2281, wave: "early", startedBy: `captain-${name}`,
        createdAt, updatedAt: createdAt + minute, ...attempt,
      }).returning({ id: leaguePayments.id }).then(([row]) => row.id));
    }
    return { teamId, ids };
  });
}
const log = (t: Test) => t.run((db) => db.select().from(leaguePaymentLog));
const backfill = (t: Test) => t.action(rebuildLog, {});

describe("rebuilding the payment log (#838)", () => {
  it("rebuilds each attempt's claim, answer and end from its row, marked rebuilt", async () => {
    const t = await setup();
    const { teamId, ids } = await team(t, "hujan", [
      { status: "failed", error: "Tidak ada jawaban dari Ngonlenin; hasilnya tidak diketahui." },
      { status: "failed", error: "AsteriPay checkout ditolak (HTTP 500)" },
      { status: "expired", paymentTransactionId: "tx-2", expiresAt: now - 5 * minute, checkedAt: now - 4 * minute },
      { status: "failed", paymentTransactionId: "tx-3", error: "Ngonlenin mencatat lunas Rp69.000, bukan Rp71.281." },
      { status: "paid", paymentTransactionId: "tx-4", method: "va", bank: "bni", vaNumber: "8808123456789012", paidAt: now - 2 * minute, checkedAt: now - minute, confirmedVia: "webhook" },
      { status: "paid", paymentTransactionId: "tx-5", paidAt: now, checkedAt: now, confirmedVia: "poll", reason: "Pembayaran kedua: tim ini sudah lunas lewat TLhujan4. Kembalikan Rp71.281 ke kapten." },
    ]);
    await backfill(t);
    const events = await log(t);
    expect(events.every((event) => event.rebuilt)).toBe(true);
    const of = (index: number) => events.filter((event) => event.paymentId === ids[index]).map((event) => [event.kind, event.source, event.problem ?? null]);
    expect(of(0)).toEqual([["claimed", "captain", null], ["timedOut", "captain", "failed"]]);
    expect(of(1)).toEqual([["claimed", "captain", null], ["failed", "api", "failed"]]);
    expect(of(2)).toEqual([["claimed", "captain", null], ["created", "api", null], ["expired", "poll", null]]);
    expect(of(3)).toEqual([["claimed", "captain", null], ["created", "api", null], ["failed", "backfill", "mismatch"]]);
    expect(of(4)).toEqual([["claimed", "captain", null], ["created", "api", null], ["paid", "webhook", null]]);
    expect(of(5)).toEqual([["claimed", "captain", null], ["created", "api", null], ["paid", "poll", "twice"]]);
    expect(events.find((event) => event.paymentId === ids[4] && event.kind === "created")).toMatchObject({ vaNumber: "8808••••••••9012", bank: "bni", transactionId: "tx-4" });
    expect(events.find((event) => event.kind === "expired")).toMatchObject({ at: now - 4 * minute, statusAfter: "expired" });
    expect(events.find((event) => event.kind === "locked")).toMatchObject({ teamId, wave: "early", price: 69000, payBy: now + 2 * day, at: now - day });
    const [summary] = await t.run((db) => db.select().from(leaguePaymentLogTeams));
    expect(summary).toMatchObject({ teamId, attempts: 6, paid: 2, status: "paid", amount: 71281, failures: 2, mismatches: 1, events: 1 + 2 + 2 + 3 + 3 + 3 + 3 });
  });

  it("rebuilds webhooks, staff's transfers and extensions, the lock's first deadline and a confirmed withdrawal", async () => {
    const t = await setup();
    const { teamId, ids } = await team(t, "angin", [
      { status: "paid", paymentTransactionId: "tx-a", paidAt: now - minute, confirmedVia: "webhook" },
    ]);
    const other = await team(t, "kabut", [
      { status: "paid", method: "transfer", amount: 69000, price: 69000, fee: 0, paidAt: now - 3 * minute, confirmedVia: "staff", confirmedBy: "staff-1", reason: "Transfer BCA" },
    ], { withdrawn: true });
    const extensionId = await t.run(async (db) => {
      await db.insert(leaguePaymentEvents).values({ paymentTransactionId: "tx-a", receivedAt: now - 2 * minute, outcome: "paid", paymentId: ids[0], amount: 71281, readStatus: "paid", readAmount: 71281 });
      await db.insert(leaguePaymentEvents).values({ paymentTransactionId: "tx-lost", receivedAt: now - minute, outcome: "unmatched", amount: 69000 });
      await db.insert(leaguePaymentEvents).values({ paymentTransactionId: "tx-shop", receivedAt: now - minute, outcome: "ignored", orderId: "order-1" });
      await db.insert(leagueWithdrawals).values({ teamId: other.teamId, season: leagueSeason, ownerId: "captain-kabut", kind: "team", key: "w/1", name: "mundur.pdf", size: 2048, state: "confirmed", decidedBy: "staff-1", decidedAt: now - minute, createdAt: now - 2 * minute });
      // Extended twice: the lock's own deadline is the first one's old deadline.
      await db.insert(accessLog).values({ at: now - 30 * minute, actorId: "staff-1", targetId: "captain-angin", change: "leaguePayBy", from: "angin", to: "Kendala bank", detail: `${now - 2 * day},${now + day}` });
      return db.insert(accessLog).values({ at: now - 20 * minute, actorId: "staff-1", targetId: "captain-angin", change: "leaguePayBy", from: "nama lama", to: "Minta lagi", detail: `${now + day},${now + 2 * day}` }).returning({ id: accessLog.id }).then(([row]) => row.id);
    });
    await backfill(t);
    const events = await log(t);
    expect(events.filter((event) => event.kind === "webhook").sort((a, b) => a.at - b.at)).toMatchObject([
      { teamId, paymentId: ids[0], webhookOutcome: "paid", amountRead: 71281, readStatus: "paid", at: now - 2 * minute },
      { webhookOutcome: "unmatched", transactionId: "tx-lost", amountRead: 69000, problem: "unmatched" },
    ]);
    expect(events.find((event) => event.webhookOutcome === "unmatched")).toMatchObject({ teamId: null });
    // The second extension names the team as it was renamed since; its captain's team still finds it.
    expect(events.filter((event) => event.kind === "payByExtended").sort((a, b) => a.at - b.at)).toMatchObject([
      { teamId, actorId: "staff-1", payByBefore: now - 2 * day, payBy: now + day, reason: "Kendala bank" },
      { teamId, payByBefore: now + day, payBy: now + 2 * day, reason: "Minta lagi", key: `access:${extensionId}` },
    ]);
    expect(events.find((event) => event.kind === "locked" && event.teamId === teamId)).toMatchObject({ payBy: now - 2 * day });
    const timeline = await t.run((db) => db.select().from(leaguePaymentLog).where(eq(leaguePaymentLog.teamId, other.teamId)).orderBy(leaguePaymentLog.at));
    expect(timeline.map((event) => event.kind)).toEqual(["locked", "markedPaid", "withdrawn"]);
    expect(events.find((event) => event.kind === "markedPaid")).toMatchObject({ actor: "staff", actorId: "staff-1", reason: "Transfer BCA", statusAfter: "paid", method: "transfer" });
  });

  it("adds nothing when run again, nor beside events logged live, across batches", async () => {
    const t = await setup();
    const many = Array.from({ length: 130 }, (_, index): Attempt => ({ status: "expired", paymentTransactionId: `tx-${index}`, expiresAt: now - minute }));
    const { teamId, ids } = await team(t, "badai", many);
    // An attempt the live log already has its claim for.
    await t.run((db) => db.insert(leaguePaymentLog).values({ season: leagueSeason, teamId, paymentId: ids[0], kind: "claimed", at: now - day, actor: "captain", source: "captain", rebuilt: false, key: `claim:${ids[0]}` }));
    const first = await backfill(t);
    expect(first).toEqual({ payments: 130 * 3 - 1, webhooks: 0, extensions: 0, teams: 1 });
    const count = (await log(t)).length;
    expect(await backfill(t)).toEqual({ payments: 0, webhooks: 0, extensions: 0, teams: 0 });
    expect(await log(t)).toHaveLength(count);
    const claims = (await log(t)).filter((event) => event.paymentId === ids[0] && event.kind === "claimed");
    expect(claims).toMatchObject([{ rebuilt: false }]);
    expect(await t.run((db) => db.select().from(leaguePaymentLogTeams))).toMatchObject([{ teamId, attempts: 130, events: count, status: "expired" }]);
  });

  it("keeps only a VA number's first and last four digits", () => {
    expect(maskVa("8808 1234 5678 9012")).toBe("8808••••••••9012");
    expect(maskVa("12345")).toBe("••••2345");
  });
});

/**
 * Five teams and a webhook no attempt knows, rebuilt into the log. Latest activity first: hujan paid by VA BNI, kabut's
 * attempt expired but it withdrew, angin's expired, badai's failed on a mismatch, petir only pressed "Daftar".
 */
async function season(t: Test) {
  const hujan = await team(t, "hujan", [{ status: "paid", paymentTransactionId: "tx-h", method: "va", bank: "bni", vaNumber: "8808123456789012", paidAt: now - 2 * minute, checkedAt: now - minute, confirmedVia: "webhook" }]);
  const kabut = await team(t, "kabut", [{ status: "expired", paymentTransactionId: "tx-k", expiresAt: now - 5 * minute, checkedAt: now - 3 * minute }], { withdrawn: true });
  const angin = await team(t, "angin", [{ status: "expired", reference: "TL-ANGIN-7Q2X", paymentTransactionId: "tx-a", expiresAt: now - 5 * minute, checkedAt: now - 4 * minute }]);
  const badai = await team(t, "badai", [{ status: "failed", paymentTransactionId: "tx-b", error: "Ngonlenin mencatat lunas Rp69.000, bukan Rp71.281." }]);
  const petir = await team(t, "petir");
  // Captains are accounts, so a search by email reads theirs.
  for (const [name, { teamId }] of Object.entries({ hujan, kabut, angin, badai, petir })) {
    const captain = await account(t, `kapten.${name}@example.com`);
    await t.run((db) => db.update(leagueTeams).set({ captainId: captain.id }).where(eq(leagueTeams.id, teamId)));
  }
  await t.run(async (db) => {
    await db.insert(leaguePaymentEvents).values({ paymentTransactionId: "tx-lost", receivedAt: now - 30 * minute, outcome: "unmatched", amount: 69000 });
  });
  await backfill(t);
  return { hujan, kabut, angin, badai, petir, owner: await account(t, "owner@example.com") };
}
const list = (filters: Partial<typeof noLogFilters> = {}, page = 1, pageSize = 25) => ({ ...noLogFilters, ...filters, page, pageSize });

describe("the payment log for staff (#838)", () => {

  it("groups the log by team, latest first, with each team's status, problems and the counts", async () => {
    const t = await setup();
    const { owner, hujan, badai } = await season(t);
    const grouped = await owner.query(teams, list());
    expect(grouped.rows.map((row) => row.code)).toEqual(["HUJAN", "KABUT", "ANGIN", "BADAI", "PETIR"]);
    expect(grouped.rows[0]).toMatchObject({ teamId: hujan.teamId, status: "paid", attempts: 1, events: 4, amount: 71281, problems: [], lastKind: "paid", matches: null });
    expect(grouped.rows.find((row) => row.teamId === badai.teamId)).toMatchObject({ status: "failed", problems: ["mismatch", "failed"], amount: 69000 });
    expect(grouped.rows.map((row) => row.problems)).toEqual([[], [], ["expired"], ["mismatch", "failed"], []]);
    expect(grouped.rows.find((row) => row.code === "KABUT")).toMatchObject({ status: "expired", withdrawn: true });
    expect(grouped.counts).toEqual({ all: 5, paid: 1, waiting: 0, expired: 2, failed: 1, none: 1 });
    expect(grouped).toMatchObject({ problems: 2, totals: { teams: 5, events: 18, unmatched: 1 }, total: 5, pageCount: 1, capped: false });
    // Semua kejadian counts the same teams for its tabs, whatever status it shows, and the staff page's tab the same events.
    expect(await owner.query(eventList, list({ status: "paid" }))).toMatchObject({ counts: grouped.counts, problems: 2 });
    expect((await owner.query(summary, {})).payments.log).toBe(18);

    expect((await owner.query(teams, list({ status: "expired" }))).rows.map((row) => row.code)).toEqual(["KABUT", "ANGIN"]);
    expect((await owner.query(teams, list({ problems: "only" }))).rows.map((row) => row.code)).toEqual(["ANGIN", "BADAI"]);
    // A page past the last shows the last; the size is kept within bounds.
    const paged = await owner.query(teams, list({}, 9, 2));
    expect(paged).toMatchObject({ page: 3, pageCount: 3, total: 5 });
    expect(paged.rows.map((row) => row.code)).toEqual(["PETIR"]);
    expect((await owner.query(teams, list({}, 1, 1000))).pageSize).toBe(100);
  });

  it("finds a team by name, code, captain's email, our reference or Ngonlenin's id, and by what happened when", async () => {
    const t = await setup();
    const { owner } = await season(t);
    const codes = async (filters: Partial<typeof noLogFilters>) => (await owner.query(teams, list(filters))).rows.map((row) => row.code);
    expect(await codes({ search: "Bada" })).toEqual(["BADAI"]);
    expect(await codes({ search: "kapten.hujan@" })).toEqual(["HUJAN"]);
    expect(await codes({ search: "tl-angin-7q2x" })).toEqual(["ANGIN"]);
    expect(await codes({ search: "tx-b" })).toEqual(["BADAI"]);
    expect(await codes({ search: "tidak ada" })).toEqual([]);
    expect(await codes({ kind: "expired" })).toEqual(["KABUT", "ANGIN"]);
    expect(await codes({ method: "va:bni" })).toEqual(["HUJAN"]);
    expect(await codes({ method: "va:bri" })).toEqual([]);
    expect(await codes({ wave: "early", status: "none" })).toEqual(["PETIR"]);
    expect(await codes({ track: "uiux" })).toEqual([]);
    expect(await codes({ track: "software", search: "hujan" })).toEqual(["HUJAN"]);
    // Only the locks happened yesterday (WIB); today's events are everyone else's.
    const yesterday = new Date(now - day + 7 * 3_600_000).toISOString().slice(0, 10);
    const today = new Date(now + 7 * 3_600_000).toISOString().slice(0, 10);
    const byDay = await owner.query(teams, list({ from: today, to: today }));
    expect(byDay.rows.map((row) => [row.code, row.matches])).toEqual([["HUJAN", 1], ["KABUT", 1], ["ANGIN", 1]]);
    expect((await owner.query(teams, list({ kind: "locked", from: yesterday, to: yesterday }))).total).toBe(5);
  });

  it("lists every event newest first, a page at a time, from either end of the log", async () => {
    const t = await setup();
    const { owner } = await season(t);
    const all = await owner.query(eventList, list({}, 1, 100));
    expect(all).toMatchObject({ total: 18, pageCount: 1, capped: false });
    expect(all.rows.map((row) => row.at)).toEqual([...all.rows.map((row) => row.at)].sort((a, b) => b - a));
    expect(all.rows[0]).toMatchObject({ kind: "paid", team: { code: "HUJAN", name: "hujan" }, method: "va", bank: "bni", transactionId: "tx-h", rebuilt: true });
    expect(all.rows.find((row) => row.kind === "created" && row.bank === "bni")).toMatchObject({ vaNumber: "8808••••••••9012" });
    // Pages of five read the same events whether from the newest end or the oldest.
    const pages = await Promise.all([1, 2, 3, 4].map((page) => owner.query(eventList, list({}, page, 5))));
    expect(pages.flatMap((page) => page.rows.map((row) => row.id))).toEqual(all.rows.map((row) => row.id));
    const locks = await owner.query(eventList, list({ kind: "locked" }, 2, 3));
    expect(locks).toMatchObject({ total: 5, page: 2, pageCount: 2 });
    expect(locks.rows.every((row) => row.kind === "locked" && row.actor === "captain")).toBe(true);
  });

  it("keeps the events that need a person, those of the teams found, and the webhook a search names", async () => {
    const t = await setup();
    const { owner } = await season(t);
    const events = async (filters: Partial<typeof noLogFilters>) => (await owner.query(eventList, list(filters))).rows.map((row) => [row.team?.code ?? null, row.kind, row.problem]);
    expect(await events({ problems: "only" })).toEqual([["ANGIN", "expired", "expired"], [null, "webhook", "unmatched"], ["BADAI", "failed", "mismatch"]]);
    expect(await events({ search: "tx-lost" })).toEqual([[null, "webhook", "unmatched"]]);
    expect(await events({ search: "tx-lost", status: "all", wave: "early" })).toEqual([]);
    expect(await events({ status: "paid", kind: "created" })).toEqual([["HUJAN", "created", null]]);
    expect(await events({ method: "qris", kind: "expired" })).toEqual([["KABUT", "expired", null], ["ANGIN", "expired", "expired"]]);
    expect((await events({ search: "petir" }))).toEqual([["PETIR", "locked", null]]);
  });

  it("says when a filter met more events than one load reads", async () => {
    const t = await setup();
    const { owner, petir } = await season(t);
    await t.run(async (db) => {
      for (let index = 0; index <= scanCap; index++) {
        await db.insert(leaguePaymentLog).values({ season: leagueSeason, teamId: petir.teamId, kind: "claimed", at: now + index, actor: "captain", source: "captain", method: "va", rebuilt: false });
      }
    });
    const read = await owner.query(eventList, list({ method: "qris" }));
    expect(read).toMatchObject({ capped: true, total: 0 });
    // The plain list reads only its page, so it is never cut short.
    expect(await owner.query(eventList, list({ kind: "claimed" }, 1, 10))).toMatchObject({ capped: false });
  });

  it("shows one team's timeline a page at a time", async () => {
    const t = await setup();
    const { owner, angin } = await season(t);
    const first = await owner.query(timeline, { teamId: angin.teamId, page: 1, pageSize: 3 });
    expect(first).toMatchObject({ total: 4, pageCount: 2 });
    expect(first.rows.map((row) => [row.kind, row.problem])).toEqual([["expired", "expired"], ["created", null], ["claimed", null]]);
    expect((await owner.query(timeline, { teamId: angin.teamId, page: 2, pageSize: 3 })).rows.map((row) => row.kind)).toEqual(["locked"]);
  });

  it("is refused without league.view", async () => {
    const t = await setup();
    const { angin } = await season(t);
    const member = await account(t, "anggota@example.com");
    await expect(member.query(teams, list())).rejects.toThrow();
    await expect(member.query(eventList, list())).rejects.toThrow();
    await expect(member.query(timeline, { teamId: angin.teamId, page: 1, pageSize: 10 })).rejects.toThrow();
    await expect(t.query(teams, list())).rejects.toThrow();
  });
});
