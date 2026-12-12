import { describe, it, expect, setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import { qrisLifetimeMs } from "../../../packages/shared/src/lib/league-payment";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { accessLog as logs, leaguePayments, leagueTeams } from "../../db/schema";
import { current, pay } from "./charge";
import { paymentTests, wave, refused } from "./charge.testing";
import { minute, paidEvent, qris, webhook, type Test } from "./gateway.testing";
import { mine } from "./mine";
import { staffPayments, markPaid as recordTransfer, exportAttempts, exportPayments, extendPayBy, extendPayByAll, payByExtendable } from "./payment-staff";
import { register } from "./registration";
import { teams, exportTeams } from "./staff";
import { create } from "./teams";
import { account } from "./teams.testing";

const { world, pending, setup } = paymentTests();
const staff = (t: Test) => account(t, "owner@example.com");
const accessLog = (t: Test) => t.run(db => db.select().from(logs));
/** Every attempt on one page of the staff list (#787). */
const allPayments = { search: "", status: "all" as const, page: 1, pageSize: 100 };

describe("payments for staff", () => {
  it("lists every attempt with its team and how it was confirmed, and the paid payments no attempt matches", async () => {
    const { t, ngonlenin, id } = await pending();
    ngonlenin.pay(id);
    await webhook(t, paidEvent(id));
    ngonlenin.payments.set("tx-lost", { id: "tx-lost", status: "paid", amount: 150000, method: "va", expiresAt: Date.now(), paidAt: Date.now() });
    await webhook(t, paidEvent("tx-lost"));
    const owner = await staff(t);
    const { rows: attempts, unmatched } = await owner.query(staffPayments, allPayments);
    expect(attempts).toMatchObject([{ team: { name: "Tim Hujan" }, wave: "regular", amount: qris.total, price: 150000, fee: qris.fee, method: "qris", status: "paid", paymentTransactionId: id, confirmedVia: "webhook", paidAt: Date.now() }]);
    expect(unmatched).toMatchObject([{ paymentTransactionId: "tx-lost", outcome: "unmatched", amount: 150000, status: "paid", team: null, expected: null }]);
  });

  it("shows a payment for another amount with the team and the amount expected", async () => {
    const { t, ngonlenin, id } = await pending();
    ngonlenin.pay(id, 1500);
    await webhook(t, paidEvent(id));
    const { rows: attempts, unmatched } = await (await staff(t)).query(staffPayments, allPayments);
    expect(attempts).toMatchObject([{ status: "failed", error: expect.any(String) }]);
    expect(unmatched).toMatchObject([{ outcome: "mismatch", amount: 1500, expected: qris.total, team: { name: "Tim Hujan" } }]);
  });

  it("marks a team paid by bank transfer with a reason, logs it, and turns the team Terdaftar", async () => {
    const { t, captain, member, teamId } = await world();
    const owner = await staff(t);
    const markPaid = (args: object = {}) => owner.mutation(recordTransfer, { teamId: teamId as string, amount: 150000, reason: "Transfer BCA 10 Des, bukti di grup panitia", ...args });
    await expect(markPaid({ reason: "   " })).rejects.toMatchObject(refused("VALIDATION"));
    await expect(markPaid({ amount: 0 })).rejects.toMatchObject(refused("VALIDATION"));
    await expect(markPaid({ amount: 1500.5 })).rejects.toMatchObject(refused("VALIDATION"));
    await markPaid();
    const [row] = await t.run((db) => db.select().from(leaguePayments));
    // A transfer has no gateway, so no service fee.
    expect(row).toMatchObject({ status: "paid", method: "transfer", amount: 150000, price: 150000, fee: 0, wave: "regular", confirmedVia: "staff", confirmedBy: owner.id, reason: "Transfer BCA 10 Des, bukti di grup panitia", paidAt: Date.now() });
    expect(await accessLog(t)).toMatchObject([{ actorId: owner.id, targetId: captain.id, change: "leaguePaid", from: "Tim Hujan", to: "Transfer BCA 10 Des, bukti di grup panitia" }]);
    expect(await member.query(mine, {})).toMatchObject({ team: { paid: { amount: 150000, price: 150000, fee: 0, method: "transfer", reference: row.reference } } });
    expect((await owner.query(teams, { search: "", track: "all", standing: "all", registration: "all", page: 1, pageSize: 25 })).rows[0]).toMatchObject({ registration: "paid" });
    expect((await owner.query(exportTeams, {}))[0]).toMatchObject({ paid: { amount: 150000 } });
    expect((await owner.query(staffPayments, allPayments)).rows).toMatchObject([{ confirmedVia: "staff", confirmedBy: "Nama owner", reason: "Transfer BCA 10 Des, bukti di grup panitia" }]);
    // Once is enough: a second mark, or the captain paying again, is refused.
    await expect(markPaid()).rejects.toMatchObject(refused("PAID"));
    await expect(captain.mutation(pay, { method: "qris" })).rejects.toMatchObject(refused("PAID"));
    expect(await captain.query(current, {})).toBeNull();
  });

  it("refuses while the captain holds a live QR, and keeps a late payment of it as a second paid attempt", async () => {
    const { t, ngonlenin, id, row, attempts } = await pending();
    const owner = await staff(t);
    const markPaid = () => owner.mutation(recordTransfer, { teamId: row.teamId, amount: 150000, reason: "Transfer BCA 10 Des" });
    await expect(markPaid()).rejects.toMatchObject({ code: "PAYING", message: expect.stringContaining("berlaku sampai 2026-12-10 10:05 WIB") });
    setSystemTime(Date.now() + qrisLifetimeMs);
    await markPaid();
    // The gateway still takes the expired QR: both payments count, and the later one says to return it (#675).
    ngonlenin.pay(id);
    await webhook(t, paidEvent(id));
    const [qr, transfer] = await attempts();
    expect([[qr.method, qr.status], [transfer.method, transfer.status]]).toEqual([["qris", "paid"], ["transfer", "paid"]]);
    expect(qr.reason).toBe(`Pembayaran kedua: tim ini sudah lunas lewat ${transfer.reference}. Kembalikan Rp${qris.total.toLocaleString("id-ID")} ke kapten.`);
  });

  it("refuses a team that has not pressed Daftar", async () => {
    const t = await setup();
    const captain = await account(t, "kapten@example.com");
    const teamId = await captain.mutation(create, { name: "Tim Hujan", track: "software" });
    await expect((await staff(t)).mutation(recordTransfer, { teamId: teamId as string, amount: 150000, reason: "Transfer" })).rejects.toMatchObject(refused("NOT_REGISTERED"));
  });

  it("gives staff a page of attempts by status, found by team, code, reference or Ngonlenin ID, with the season's summary (#787)", async () => {
    const t = await setup();
    const owner = await staff(t);
    const now = Date.now();
    const ids = await t.run(async (db) => {
      const teamIds = [];
      for (const [name, code] of [["Tim Hujan", "HUJAN234"], ["Tim Pelangi", "PELANG23"], ["Tim Senja", "SENJA234"]]) {
        teamIds.push(await db.insert(leagueTeams).values({ season: leagueSeason, name, track: "software", code, inviteToken: `I${code}`, captainId: owner.id, createdBy: owner.id, createdAt: now, updatedAt: now }).returning({ id: leagueTeams.id }).then(([row]) => row.id));
      }
      // Oldest first: Hujan expired, then paid; Pelangi failed; Senja paid by QRIS and then again by staff; Senja still waits on a new code.
      const attempts = [[0, "expired", undefined], [0, "paid", "tx-hujan"], [1, "failed", undefined], [2, "paid", "tx-senja"], [2, "paid", undefined], [2, "pending", "tx-baru"]] as const;
      const rows = [];
      for (const [index, [team, status, transaction]] of attempts.entries()) {
        rows.push(await db.insert(leaguePayments).values({
          teamId: teamIds[team], season: leagueSeason, reference: `TL${index}REF`, status, method: transaction ? "qris" : "transfer", amount: 150000, price: 150000, fee: 0, wave: "regular",
          startedBy: owner.id, createdAt: now + index * 1000, updatedAt: now, ...(transaction ? { paymentTransactionId: transaction } : {}),
          ...(status === "paid" ? { paidAt: now, confirmedVia: transaction ? "webhook" as const : "staff" as const, ...(transaction ? {} : { confirmedBy: owner.id, reason: "Transfer BCA" }) } : {}),
        }).returning({ id: leaguePayments.id }).then(([row]) => row.id));
      }
      return rows;
    });
    const list = { search: "", status: "all" as "all" | "paid" | "waiting" | "expired" | "failed", page: 1, pageSize: 4 };
    const page = (args: Partial<typeof list>) => owner.query(staffPayments, { ...list, ...args });
    const references = (result: { rows: { reference: string }[] }) => result.rows.map((row) => row.reference);
    const first = await page({});
    // Newest first; the summary and the payments to check are the season's, whatever the page.
    expect(first).toMatchObject({ total: 6, page: 1, pageSize: 4, pageCount: 2, counts: { all: 6, paid: 3, waiting: 1, expired: 1, failed: 1 }, summary: { attempts: 6, paid: 3, price: 450000 }, twice: [{ id: expect.any(String), name: "Tim Senja", code: "SENJA234" }] });
    expect(references(first)).toEqual(["TL5REF", "TL4REF", "TL3REF", "TL2REF"]);
    expect(first.rows[1]).toMatchObject({ id: ids[4], team: { name: "Tim Senja" }, status: "paid", confirmedVia: "staff", confirmedBy: "Nama owner", paidTwice: true });
    expect(first.rows[0]).toMatchObject({ status: "pending", paidTwice: false });
    expect(references(await page({ page: 2 }))).toEqual(["TL1REF", "TL0REF"]);
    // A page past the end comes back as the last one.
    expect(await page({ page: 9 })).toMatchObject({ page: 2, pageCount: 2 });
    // The status and the search narrow before the page is cut, and the counts follow the search.
    expect(references(await page({ status: "paid" }))).toEqual(["TL4REF", "TL3REF", "TL1REF"]);
    expect(references(await page({ status: "waiting" }))).toEqual(["TL5REF"]);
    expect(await page({ search: "senja" })).toMatchObject({ total: 3, counts: { all: 3, paid: 2, waiting: 1, expired: 0 }, summary: { attempts: 6 } });
    expect(references(await page({ search: "pelang23" }))).toEqual(["TL2REF"]);
    expect(references(await page({ search: "tl0ref" }))).toEqual(["TL0REF"]);
    expect(references(await page({ search: "tx-hujan" }))).toEqual(["TL1REF"]);
    expect(await page({ search: "senja", status: "failed" })).toMatchObject({ total: 0, rows: [], page: 1, pageCount: 1 });
    // The CSV reads every attempt, newest first, whatever the page.
    expect((await owner.query(exportAttempts, {})).map((row) => [row.reference, row.team?.code, row.confirmedBy])).toEqual([
      ["TL5REF", "SENJA234", null], ["TL4REF", "SENJA234", "Nama owner"], ["TL3REF", "SENJA234", null], ["TL2REF", "PELANG23", null], ["TL1REF", "HUJAN234", null], ["TL0REF", "HUJAN234", null],
    ]);
    // A member without "Lihat Tech League" is refused both.
    const member = await account(t, "member@example.com");
    await expect(member.query(staffPayments, list)).rejects.toMatchObject(refused("FORBIDDEN"));
    await expect(member.query(exportAttempts, {})).rejects.toMatchObject(refused("FORBIDDEN"));
  });

  it("logs each download of the payments CSV with its row count", async () => {
    const { t } = await pending();
    const owner = await staff(t);
    expect(await owner.mutation(exportPayments, {})).toBe(1);
    expect(await accessLog(t)).toMatchObject([{ actorId: owner.id, targetId: "", change: "leaguePaymentsExport", from: "", to: "1" }]);
  });
});

describe("extending a team's deadline to pay (#835)", () => {
  const day = 86_400_000;
  const extend = (owner: Awaited<ReturnType<typeof staff>>, teamId: string, days = 1, reason = "Kendala bank kapten") =>
    owner.mutation(extendPayBy, { teamId: teamId as string, days, reason });
  const lockOf = async (t: Test, teamId: string) => (await t.run((db) => db.select().from(leagueTeams).where(eq(leagueTeams.id, teamId)).then(([row]) => row)))!.registrationLock!;

  it("moves the stored deadline by whole days from where it stands, keeps the wave and price, and logs it", async () => {
    const { t, captain, teamId } = await world();
    const owner = await staff(t);
    const before = await lockOf(t, teamId);
    expect(before.payBy).toBeDefined();
    const payBy = await extend(owner, teamId, 2, "  Kendala bank kapten  ");
    expect(payBy).toBe(before.payBy! + 2 * day);
    expect(await lockOf(t, teamId)).toEqual({ ...before, payBy });
    expect(await accessLog(t)).toMatchObject([{ actorId: owner.id, targetId: captain.id, change: "leaguePayBy", from: "Tim Hujan", to: "Kendala bank kapten", detail: `${before.payBy},${payBy}` }]);
    // A second extension counts from the new deadline.
    expect(await extend(owner, teamId)).toBe(payBy + day);
  });

  it("counts from payByBeforeOpen for a team that registered before payment opened", async () => {
    const { t, teamId } = await world();
    const owner = await staff(t);
    const early = { ...(await lockOf(t, teamId)) };
    delete early.payBy;
    await t.run((db) => db.update(leagueTeams).set({ registrationLock: early }).where(eq(leagueTeams.id, teamId)));
    expect(await extend(owner, teamId)).toBe(Date.parse("2026-12-13T23:59:59.999+07:00"));
    expect(await accessLog(t)).toMatchObject([{ detail: `${Date.parse("2026-12-12T23:59:59.999+07:00")},${Date.parse("2026-12-13T23:59:59.999+07:00")}` }]);
  });

  it("makes a lapsed team payable again, and Daftar keeps the wave and price while the extension holds", async () => {
    const { t, captain, teamId, attempts } = await world();
    const owner = await staff(t);
    const before = await lockOf(t, teamId);
    setSystemTime(before.payBy! + minute);
    await expect(captain.mutation(pay, { method: "qris" })).rejects.toMatchObject(refused("NOT_REGISTERED"));
    const page = { search: "", track: "all" as const, standing: "all" as const, registration: "all" as const, page: 1, pageSize: 25 };
    expect((await owner.query(teams, page)).rows[0]).toMatchObject({ registration: "lapsed" });
    const payBy = await extend(owner, teamId);
    expect((await owner.query(teams, page)).rows[0]).toMatchObject({ registration: "pending", lock: { payBy } });
    // A Daftar now would lock today's price; the extended lock holds instead.
    wave.price = 160000;
    await captain.mutation(register, { accepted: true });
    expect(await lockOf(t, teamId)).toEqual({ ...before, payBy });
    await captain.mutation(pay, { method: "qris" });
    expect(await attempts()).toMatchObject([{ status: "claimed", price: 150000, wave: "regular" }]);
  });

  it("refuses a paid team, a withdrawn team, a team that has not pressed Daftar, bad days or no reason, and anyone without league.manage", async () => {
    const { t, captain, member, teamId } = await world();
    const owner = await staff(t);
    const before = await lockOf(t, teamId);
    for (const days of [0, 1.5, 15]) await expect(extend(owner, teamId, days)).rejects.toMatchObject(refused("VALIDATION"));
    await expect(extend(owner, teamId, 1, "   ")).rejects.toMatchObject(refused("VALIDATION"));
    await expect(extend(owner, teamId, 1, "x".repeat(501))).rejects.toMatchObject(refused("VALIDATION"));
    for (const caller of [captain, member]) await expect(caller.mutation(extendPayBy, { teamId: teamId as string, days: 1, reason: "Minta" })).rejects.toThrow();
    await expect(captain.query(payByExtendable, {})).rejects.toThrow();
    await t.run((db) => db.update(leagueTeams).set({ withdrawnAt: Date.now() }).where(eq(leagueTeams.id, teamId)));
    await expect(extend(owner, teamId)).rejects.toMatchObject(refused("WITHDRAWN"));
    await t.run((db) => db.update(leagueTeams).set({ withdrawnAt: null }).where(eq(leagueTeams.id, teamId)));
    await t.run((db) => db.insert(leaguePayments).values({
      teamId: teamId as string, season: leagueSeason, reference: "TL23456789ABCDEFGHJK", status: "paid", method: "transfer", amount: 150000, wave: "regular",
      startedBy: "staff", createdAt: Date.now(), updatedAt: Date.now(), paidAt: Date.now(), confirmedVia: "staff", confirmedBy: "staff", reason: "Transfer BCA",
    }));
    await expect(extend(owner, teamId)).rejects.toMatchObject(refused("PAID"));
    const other = await account(t, "lain@example.com");
    const unregistered = await other.mutation(create, { name: "Tim Angin", track: "software" });
    await expect(extend(owner, unregistered)).rejects.toMatchObject(refused("NOT_REGISTERED"));
    expect(await lockOf(t, teamId)).toEqual(before);
    expect(await accessLog(t)).toEqual([]);
  });

  it("extends all at once only the teams that qualify, at most 100 a call", async () => {
    const { t, teamId } = await world();
    const owner = await staff(t);
    const lock = await lockOf(t, teamId);
    const now = Date.now();
    const team = (name: string, extra: object) => t.run((db) => db.insert(leagueTeams).values({
      season: leagueSeason, name, track: "software", code: name.slice(4, 10).toUpperCase().padEnd(6, "X"), inviteToken: name, createdBy: "staff", createdAt: now, updatedAt: now, ...extra,
    }).returning({ id: leagueTeams.id }).then(([row]) => row.id));
    const lapsed = await team("Tim Lewat", { registrationLock: { ...lock, payBy: now - minute } });
    const imported = await team("Tim Impor", { registrationLock: lock, registration: { paid: true, importedAt: now, importedBy: "staff" } });
    const transferred = await team("Tim Transfer", { registrationLock: lock });
    await t.run((db) => db.insert(leaguePayments).values({
      teamId: transferred, season: leagueSeason, reference: "TL23456789ABCDEFGHJK", status: "paid", method: "transfer", amount: 150000, wave: "regular",
      startedBy: "staff", createdAt: now, updatedAt: now, paidAt: now, confirmedVia: "staff", confirmedBy: "staff", reason: "Transfer BCA",
    }));
    const withdrawn = await team("Tim Mundur", { registrationLock: lock, withdrawnAt: now });
    const unregistered = await team("Tim Angin", {});
    expect(await owner.query(payByExtendable, {})).toEqual([
      { id: lapsed, name: "Tim Lewat", payBy: now - minute }, { id: teamId, name: "Tim Hujan", payBy: lock.payBy! },
    ]);
    const all = [teamId as string, lapsed, imported, transferred, withdrawn, unregistered];
    const extendAll = (teamIds: string[]) => owner.mutation(extendPayByAll, { teamIds, days: 3, reason: "Ngonlenin gangguan" });
    await expect(extendAll(Array(101).fill(lapsed))).rejects.toMatchObject(refused("VALIDATION"));
    expect(await extendAll(all)).toEqual({ extended: 2, skipped: 4 });
    expect((await lockOf(t, teamId)).payBy).toBe(lock.payBy! + 3 * day);
    expect((await lockOf(t, lapsed)).payBy).toBe(now - minute + 3 * day);
    for (const id of [imported, transferred, withdrawn]) expect(await lockOf(t, id)).toEqual(lock);
    expect((await t.run((db) => db.select().from(leagueTeams).where(eq(leagueTeams.id, unregistered)).then(([row]) => row)))!.registrationLock).toBeNull();
    expect((await accessLog(t)).map((row) => [row.change, row.from])).toEqual([["leaguePayBy", "Tim Hujan"], ["leaguePayBy", "Tim Lewat"]]);
  });
});
