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
