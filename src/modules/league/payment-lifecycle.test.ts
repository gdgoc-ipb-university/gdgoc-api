import { describe, it, expect, setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import { claimTimeoutMs, lateReadsMs, maxAttemptsPerHour, merchantApiBanks, qrisLifetimeMs, vaBanks } from "../../../packages/shared/src/lib/league-payment";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { accessLog, leaguePaymentLog, leaguePaymentLogTeams, leaguePayments, leagueTeams, leagueWithdrawals } from "../../db/schema";
import { banks, current, pay } from "./charge";
import { paymentTests, runDue, refused } from "./charge.testing";
import { decide } from "./decisions";
import { events as webhookEvents, minute, paidEvent, qris, webhook, type Test } from "./gateway.testing";
import { mine as teamHome } from "./mine";
import { poll } from "./ngonlenin";
import { markPaid, extendPayBy, staffPayments } from "./payment-staff";
import { register } from "./registration";
import { account } from "./teams.testing";

const { world, pending } = paymentTests();
const staff = (t: Test) => account(t, "owner@example.com");

describe("the paid state on the team home", () => {
  it("gives every member the paid payment in league.mine, says whether payment is configured, and keeps Daftar from locking again", async () => {
    const { t, ngonlenin, captain, member, attempts, teamId } = await pending();
    expect(await member.query(teamHome, {})).toMatchObject({ paymentConfigured: true, team: { paid: null } });
    const [row] = await attempts();
    ngonlenin.pay(row.paymentTransactionId!);
    await t.action(poll, {});
    for (const caller of [captain, member]) {
      expect(await caller.query(teamHome, {})).toMatchObject({ team: { paid: { amount: qris.total, price: 150000, fee: qris.fee, paidAt: Date.now(), reference: row.reference, method: "qris" } } });
    }
    // Paid after the deadline: the lock lapsed, but Daftar keeps the paid team's lock.
    setSystemTime(Date.now() + 4 * 86400000);
    const before = (await t.run((db) => db.select().from(leagueTeams).where(eq(leagueTeams.id, teamId)).then(([row]) => row)))!.registrationLock;
    await captain.mutation(register, { accepted: true });
    expect((await t.run((db) => db.select().from(leagueTeams).where(eq(leagueTeams.id, teamId)).then(([row]) => row)))!.registrationLock).toEqual(before);
    t.config.leaguePaymentConfigured = false;
    expect(await member.query(teamHome, {})).toMatchObject({ paymentConfigured: false });
  });
});

describe("on Ngonlenin's merchant API (#755)", () => {
  const merchantId = "0193f000-0000-7000-8000-00000000abcd";
  const retry = async (t: Test) => { setSystemTime(Date.now() + 5_000); await runDue(t); };

  it("creates under the merchant with our reference, reads by it, and settles on the v1 webhook", async () => {
    const { t, ngonlenin, captain, attempts } = await world({ NGONLENIN_MERCHANT_ID: merchantId }, true);
    await captain.mutation(pay, { method: "qris" });
    await runDue(t);
    const [row] = await attempts();
    expect(ngonlenin.creates).toEqual([{ orderReference: row.reference, amount: String(qris.total), method: "qris", customer: { name: "Nama kapten", email: "kapten@example.com" } }]);
    expect(row).toMatchObject({ status: "pending", paymentTransactionId: "0193a1b2-0000-7000-8000-000000000001", qrCode: expect.stringContaining("000201") });
    // An attempt whose create answer was lost has no id: the webhook's orderReference still finds it, and gives it the id.
    await t.run((db) => db.update(leaguePayments).set({ paymentTransactionId: null }).where(eq(leaguePayments.id, row.id)));
    ngonlenin.pay("0193a1b2-0000-7000-8000-000000000001");
    const paidAt = new Date(Date.now() - minute).toISOString();
    const envelope = { id: "ev-1", type: "payment.paid", merchantId, createdAt: paidAt, data: { paymentTransactionId: "0193a1b2-0000-7000-8000-000000000001", orderReference: row.reference, status: "paid", amount: String(qris.total), orderId: null, paidAt } };
    expect((await webhook(t, envelope)).status).toBe(200);
    expect(ngonlenin.reads).toEqual([row.reference]);
    expect(await attempts()).toMatchObject([{ status: "paid", confirmedVia: "webhook", paidAt: Date.parse(paidAt), paymentTransactionId: "0193a1b2-0000-7000-8000-000000000001" }]);
    // Ngonlenin retries a delivery; the retry is answered as a duplicate.
    expect(await (await webhook(t, envelope)).json()).toEqual({ ok: true, duplicate: true });
    expect(await (await webhook(t, { id: "ev-2", type: "webhook.test", merchantId, data: {} }, { event: "webhook.test" })).json()).toEqual({ ok: true, test: true });
  });

  it("sends the same create again after a 503 and while the gateway is still processing, making one payment", async () => {
    const { t, ngonlenin, captain, attempts } = await world({ NGONLENIN_MERCHANT_ID: merchantId }, true);
    let calls = 0;
    ngonlenin.fail = () => ++calls === 1 ? Response.json({ message: "Service unavailable", data: {}, meta: { requestId: "req-503" } }, { status: 503 }) : null;
    ngonlenin.merchantStatus = "processing";
    await captain.mutation(pay, { method: "qris" });
    await runDue(t);
    expect(await attempts()).toMatchObject([{ status: "claimed" }]);
    await retry(t);
    expect(await attempts()).toMatchObject([{ status: "claimed" }]);
    ngonlenin.payments.get("0193a1b2-0000-7000-8000-000000000001")!.status = "awaiting_payment";
    await retry(t);
    expect(ngonlenin.creates).toHaveLength(2);
    expect(ngonlenin.creates[1]).toEqual(ngonlenin.creates[0]);
    expect(ngonlenin.payments.size).toBe(1);
    expect(await attempts()).toMatchObject([{ status: "pending", paymentTransactionId: "0193a1b2-0000-7000-8000-000000000001" }]);
  });

  it("keeps what Ngonlenin said about a create that failed, and lets the captain try again", async () => {
    const { t, ngonlenin, captain, attempts } = await world({ NGONLENIN_MERCHANT_ID: merchantId }, true);
    ngonlenin.merchantStatus = "failed";
    await captain.mutation(pay, { method: "qris" });
    await runDue(t);
    expect(await attempts()).toMatchObject([{ status: "failed", error: "Ngonlenin gagal membuat pembayaran (status failed, request req-1)." }]);
    ngonlenin.merchantStatus = "awaiting_payment";
    ngonlenin.fail = () => Response.json({ message: "amount: Invalid", data: { errors: [] }, meta: { requestId: "req-400" } }, { status: 400 });
    await captain.mutation(pay, { method: "qris" });
    await runDue(t);
    // A 400 is not sent again: the same request would fail the same way.
    expect((await attempts()).map((row) => row.error)).toEqual(["Ngonlenin gagal membuat pembayaran (status failed, request req-1).", "amount: Invalid (HTTP 400, request req-400)"]);
    ngonlenin.fail = () => new Response("down", { status: 502 });
    await captain.mutation(pay, { method: "qris" });
    for (let round = 0; round <= 3; round++) await (round ? retry(t) : runDue(t));
    expect((await attempts()).at(-1)).toMatchObject({ status: "failed", error: "Ngonlenin menjawab 502. (HTTP 502)" });
  });

  it("offers only the banks the merchant API takes", async () => {
    const { t, ngonlenin, captain } = await world({ NGONLENIN_MERCHANT_ID: merchantId }, true);
    expect(await captain.query(banks, {})).toEqual(merchantApiBanks);
    await expect(captain.mutation(pay, { method: "va", bank: "bca" })).rejects.toMatchObject(refused("VALIDATION"));
    await captain.mutation(pay, { method: "va", bank: "bni" });
    await runDue(t);
    expect(ngonlenin.creates).toMatchObject([{ method: "va", bank: "bni" }]);
    t.config.ngonlenin!.api = "v1";
    expect(await captain.query(banks, {})).toEqual(vaBanks.map((bank) => bank.code));
  });
});

describe("a new code once the last one expired (#675)", () => {
  const paidReference = async (member: Awaited<ReturnType<typeof world>>["member"]) => {
    const mine = await member.query(teamHome, {});
    return mine.eligible ? mine.team?.paid?.reference : undefined;
  };

  it("makes a new QRIS code at the same price and wave once the first expired, and keeps reading the first", async () => {
    const { t, ngonlenin, captain, attempts } = await pending();
    setSystemTime(Date.now() + qrisLifetimeMs);
    expect(await captain.query(current, {})).toMatchObject({ status: "pending", expiresAt: Date.now() });
    await captain.mutation(pay, { method: "qris" });
    await runDue(t);
    const [first, second] = await attempts();
    expect(second).toMatchObject({ status: "pending", amount: first.amount, price: first.price, fee: first.fee, wave: first.wave, expiresAt: Date.now() + qrisLifetimeMs });
    expect(second.reference).not.toBe(first.reference);
    // Before the new code was made, the first was read once more; it is read on until ten minutes after it expired.
    expect(ngonlenin.reads).toEqual([first.paymentTransactionId!]);
    setSystemTime(Date.now() + minute);
    await t.action(poll, {});
    expect(ngonlenin.reads.slice(1).sort()).toEqual([first.paymentTransactionId!, second.paymentTransactionId!].sort());
  });

  it.each([-1, 0])("checks a missing old code before creating another at the final-read boundary %+d ms", async (offset) => {
    const { t, ngonlenin, captain, id, row, attempts } = await pending();
    ngonlenin.payments.delete(id);
    setSystemTime(row.expiresAt! + lateReadsMs + offset);
    await captain.mutation(pay, { method: "qris" });
    await runDue(t);
    expect(ngonlenin.reads).toEqual([id]);
    expect(await attempts()).toMatchObject([{ status: offset < 0 ? "pending" : "expired" }, { status: "pending" }]);
  });

  it("lets a later paid read override a final 404 instead of issuing a second code", async () => {
    const { t, ngonlenin, captain, id, row, attempts } = await pending();
    const payment = ngonlenin.payments.get(id)!;
    ngonlenin.payments.delete(id);
    setSystemTime(row.expiresAt! + lateReadsMs);
    await t.action(poll, {});
    expect(await attempts()).toMatchObject([{ status: "expired" }]);
    ngonlenin.payments.set(id, payment);
    ngonlenin.pay(id);
    setSystemTime(Date.now() + minute);
    await captain.mutation(pay, { method: "qris" });
    await runDue(t);
    expect(ngonlenin.creates).toHaveLength(1);
    expect(await attempts()).toMatchObject([{ status: "paid", confirmedVia: "poll", error: null }, { status: "failed" }]);
  });

  it("settles the team instead of making a new code when the old one turns out paid", async () => {
    const { t, ngonlenin, captain, member, id, row, attempts } = await pending();
    setSystemTime(Date.now() + qrisLifetimeMs);
    // The QR was paid at the last moment; neither webhook nor poll has said so yet.
    ngonlenin.pay(id);
    await captain.mutation(pay, { method: "qris" });
    await runDue(t);
    expect(ngonlenin.creates).toHaveLength(1);
    expect(await attempts()).toMatchObject([{ status: "paid", confirmedVia: "poll" }, { status: "failed", error: `Tidak dibuat: pembayaran ${row.reference} ternyata sudah lunas.` }]);
    expect(await paidReference(member)).toBe(row.reference);
    await expect(captain.mutation(pay, { method: "qris" })).rejects.toMatchObject(refused("PAID"));
  });

  it("settles the team once when the old code is paid after the new one is made, and marks the second payment for staff to return", async () => {
    const { t, ngonlenin, captain, member, id, row, attempts } = await pending();
    setSystemTime(Date.now() + qrisLifetimeMs);
    await captain.mutation(pay, { method: "qris" });
    await runDue(t);
    const [, next] = await attempts();
    // The old QR is paid after the new one exists: the next poll, still within ten minutes of its expiry, settles the team.
    ngonlenin.pay(id);
    setSystemTime(Date.now() + minute);
    await t.action(poll, {});
    expect(await paidReference(member)).toBe(row.reference);
    // Someone pays the new QR too, and its webhook comes in: the team stays settled by the first, and staff see a refund.
    setSystemTime(Date.now() + minute);
    ngonlenin.pay(next.paymentTransactionId!);
    await webhook(t, paidEvent(next.paymentTransactionId!));
    const [first, second] = await attempts();
    expect([first.status, first.reason, second.status]).toEqual(["paid", null, "paid"]);
    expect(second.reason).toContain(`Pembayaran kedua: tim ini sudah lunas lewat ${row.reference}`);
    expect(await paidReference(member)).toBe(row.reference);
    // The poll's own late read of the first changes nothing more.
    await t.action(poll, {});
    expect((await attempts()).filter((attempt) => attempt.status === "paid")).toHaveLength(2);
  });

  it("lets a team start at most eight payments an hour, and says when it may start the next", async () => {
    const { t, captain, attempts } = await world();
    const started = Date.now();
    for (let n = 0; n < maxAttemptsPerHour; n++) {
      await captain.mutation(pay, { method: "qris" });
      await runDue(t);
      setSystemTime(Date.now() + qrisLifetimeMs);
    }
    await expect(captain.mutation(pay, { method: "qris" })).rejects.toMatchObject({ code: "RATE_LIMITED", message: expect.stringContaining("11.00 WIB") });
    setSystemTime(started + 3600_000 + 1);
    await captain.mutation(pay, { method: "qris" });
    expect(await attempts()).toHaveLength(maxAttemptsPerHour + 1);
  });

  it("lets a team whose tries all failed or expired pay, as the teams caught by Ngonlenin's migration on 7 December", async () => {
    const { t, ngonlenin, captain, teamId, attempts } = await world();
    const earlier = Date.now() - 2 * 86400000;
    await t.run(async (db) => {
      for (let n = 0; n < 10; n++) {
        await db.insert(leaguePayments).values({
          teamId, season: leagueSeason, reference: `TLOLD${n}`, status: n < 9 ? "failed" : "expired", method: "qris", amount: qris.total, price: 150000, fee: qris.fee, wave: "regular",
          ...(n < 9 ? {} : { paymentTransactionId: "tx-old", expiresAt: earlier + qrisLifetimeMs }), startedBy: captain.id, createdAt: earlier + n * minute, updatedAt: earlier + n * minute,
        });
      }
    });
    await captain.mutation(pay, { method: "qris" });
    await runDue(t);
    expect(ngonlenin.creates).toHaveLength(1);
    expect((await attempts()).at(-1)).toMatchObject({ status: "pending", qrCode: expect.stringContaining("000201") });
    expect(await captain.query(current, {})).toMatchObject({ status: "pending", expiresAt: Date.now() + qrisLifetimeMs });
  });
});

describe("the payment log (#838)", () => {
  const log = (t: Test) => t.run((db) => db.select().from(leaguePaymentLog).orderBy(leaguePaymentLog.creationTime, leaguePaymentLog.id));
  const tally = async (t: Test) => (await log(t)).reduce<Record<string, number>>((sum, event) => ({ ...sum, [event.kind]: (sum[event.kind] ?? 0) + 1 }), {});
  const summary = (t: Test, teamId: string) => t.run((db) => db.select().from(leaguePaymentLogTeams).where(eq(leaguePaymentLogTeams.teamId, teamId)).then(([row]) => row));

  it("writes one event per change from Daftar to paid, and nothing for a read that changes nothing", async () => {
    const { t, ngonlenin, captain, teamId, attempts } = await world();
    expect(await log(t)).toMatchObject([{ kind: "locked", teamId, actor: "captain", actorId: captain.id, source: "captain", wave: "regular", price: 150000, rebuilt: false }]);
    await captain.mutation(pay, { method: "va", bank: "bca" });
    await runDue(t);
    const [row] = await attempts();
    const [, claimed, created] = await log(t);
    expect(claimed).toMatchObject({ kind: "claimed", paymentId: row.id, statusAfter: "claimed", method: "va", bank: "bca", amount: row.amount, price: 150000, fee: row.fee, reference: row.reference });
    // Ngonlenin's answer, its VA number only partly.
    expect(created).toMatchObject({ kind: "created", actor: "ngonlenin", source: "api", statusBefore: "claimed", statusAfter: "pending", transactionId: row.paymentTransactionId, expiresAt: row.expiresAt, vaNumber: "8808••••••••0000" });
    // A read that finds it still waiting only stamps the attempt.
    setSystemTime(Date.now() + minute);
    await t.action(poll, {});
    expect(await log(t)).toHaveLength(3);
    ngonlenin.pay(row.paymentTransactionId!);
    await webhook(t, paidEvent(row.paymentTransactionId!, row.amount));
    await webhook(t, paidEvent(row.paymentTransactionId!, row.amount));
    await t.action(poll, {});
    expect(await tally(t)).toEqual({ locked: 1, claimed: 1, created: 1, webhook: 2, paid: 1 });
    const events = await log(t);
    expect(events.find((event) => event.kind === "paid")).toMatchObject({ source: "webhook", statusBefore: "pending", statusAfter: "paid", amountRead: row.amount, readStatus: "paid" });
    expect(events.slice(-3).map((event) => event.kind)).toEqual(["paid", "webhook", "webhook"]);
    expect(events.filter((event) => event.kind === "webhook").map((event) => event.webhookOutcome)).toEqual(["paid", "duplicate"]);
    expect(await summary(t, teamId)).toMatchObject({ events: 6, attempts: 1, paid: 1, status: "paid", amount: row.amount, failures: 0, lastKind: "webhook" });
  });

  it("logs a failed create, a claim that timed out and an expiry once each", async () => {
    const { t, ngonlenin, captain, teamId } = await world();
    ngonlenin.fail = () => Response.json({ code: "INTERNAL_ERROR", message: "AsteriPay checkout ditolak" }, { status: 500 });
    await captain.mutation(pay, { method: "qris" });
    await runDue(t);
    ngonlenin.fail = null;
    // A claim whose action never answers, then a new one replaces it.
    await captain.mutation(pay, { method: "qris" });
    setSystemTime(Date.now() + claimTimeoutMs);
    await captain.mutation(pay, { method: "qris" });
    await runDue(t);
    setSystemTime(Date.now() + qrisLifetimeMs + lateReadsMs);
    await t.action(poll, {});
    setSystemTime(Date.now() + minute);
    await t.action(poll, {});
    expect(await tally(t)).toEqual({ locked: 1, claimed: 3, failed: 1, timedOut: 1, created: 1, expired: 1 });
    const events = await log(t);
    expect(events.find((event) => event.kind === "failed")).toMatchObject({ actor: "ngonlenin", source: "api", statusBefore: "claimed", statusAfter: "failed", reason: "AsteriPay checkout ditolak (HTTP 500)", problem: "failed" });
    expect(events.find((event) => event.kind === "timedOut")).toMatchObject({ actor: "system", source: "captain", statusAfter: "failed", problem: "failed" });
    expect(events.find((event) => event.kind === "expired")).toMatchObject({ actor: "system", source: "poll", statusBefore: "pending", statusAfter: "expired" });
    expect(await summary(t, teamId)).toMatchObject({ attempts: 3, paid: 0, status: "expired", failures: 2 });
  });

  it("logs a mismatch and a webhook no attempt knows as problems", async () => {
    const { t, ngonlenin, id, teamId } = await pending();
    ngonlenin.payments.set("tx-lost", { id: "tx-lost", status: "paid", amount: 150000, method: "qris", expiresAt: Date.now() + 60 * minute, paidAt: Date.now() });
    setSystemTime(Date.now() + 1);
    await webhook(t, paidEvent("tx-lost"));
    expect((await log(t)).at(-1)).toMatchObject({ kind: "webhook", webhookOutcome: "unmatched", transactionId: "tx-lost", amountRead: 150000, problem: "unmatched" });
    expect((await log(t)).at(-1)!.teamId).toBeNull();
    // Paid at the gateway for the registration fee alone.
    setSystemTime(Date.now() + 1);
    ngonlenin.pay(id, 150000);
    await webhook(t, paidEvent(id));
    expect((await log(t)).filter((event) => event.problem).map((event) => [event.kind, event.problem])).toEqual([["webhook", "unmatched"], ["failed", "mismatch"], ["webhook", "mismatch"]]);
    expect((await log(t)).find((event) => event.kind === "failed")).toMatchObject({ source: "webhook", amountRead: 150000, reason: "Ngonlenin mencatat lunas Rp150.000, bukan Rp154.959." });
    expect(await summary(t, teamId)).toMatchObject({ mismatches: 2, paid: 0, status: "failed" });
  });

  it("logs a second payment of a settled team as a problem, with the refund note", async () => {
    const { t, ngonlenin, captain, id, row, teamId, attempts } = await pending();
    setSystemTime(Date.now() + qrisLifetimeMs);
    await captain.mutation(pay, { method: "qris" });
    await runDue(t);
    const [, next] = await attempts();
    ngonlenin.pay(id);
    setSystemTime(Date.now() + minute);
    await t.action(poll, {});
    setSystemTime(Date.now() + minute);
    ngonlenin.pay(next.paymentTransactionId!);
    await webhook(t, paidEvent(next.paymentTransactionId!));
    const paid = (await log(t)).filter((event) => event.kind === "paid");
    expect(paid).toMatchObject([{ paymentId: row.id, source: "poll" }, { paymentId: next.id, source: "webhook", problem: "twice", reason: expect.stringContaining(`sudah lunas lewat ${row.reference}`) }]);
    expect(paid[0].problem).toBeNull();
    expect(await summary(t, teamId)).toMatchObject({ attempts: 2, paid: 2, status: "paid", amount: row.amount });
  });

  it("logs Tandai lunas, Perpanjang batas bayar and a confirmed team withdrawal with who did it and why", async () => {
    const { t, captain, teamId } = await world();
    const other = await world();
    const owner = await staff(t);
    const lock = (await t.run((db) => db.select().from(leagueTeams).where(eq(leagueTeams.id, teamId)).then(([row]) => row)))!.registrationLock!;
    await owner.mutation(extendPayBy, { teamId, days: 2, reason: "Kendala bank kapten" });
    await owner.mutation(markPaid, { teamId, amount: 150000, reason: "Transfer BCA" });
    const [extension] = await t.run((db) => db.select().from(accessLog));
    const withdrawalId = await t.run((db) => db.insert(leagueWithdrawals).values({ teamId, season: leagueSeason, ownerId: captain.id, kind: "team", key: "w/1", name: "mundur.pdf", size: 2048, state: "waiting", createdAt: Date.now() }).returning({ id: leagueWithdrawals.id }).then(([row]) => row.id));
    await owner.mutation(decide, { withdrawalId, decision: "confirmed" });
    const [, extended, marked, withdrawn] = await log(t);
    expect(extended).toMatchObject({ kind: "payByExtended", actor: "staff", actorId: owner.id, source: "staff", payByBefore: lock.payBy, payBy: lock.payBy! + 2 * 86_400_000, reason: "Kendala bank kapten", key: `access:${extension.id}` });
    expect(marked).toMatchObject({ kind: "markedPaid", actorId: owner.id, method: "transfer", amount: 150000, statusAfter: "paid", reason: "Transfer BCA" });
    expect(withdrawn).toMatchObject({ kind: "withdrawn", teamId, actorId: owner.id, key: `withdrawal:${withdrawalId}` });
    expect(await summary(t, teamId)).toMatchObject({ events: 4, status: "paid", paid: 1 });
    expect(await log(other.t)).toHaveLength(1);
  });
});

it("does not issue a code if a slow read outlives the new claim", async () => {
  const { t, captain, ngonlenin, attempts } = await pending();
  setSystemTime(Date.now() + qrisLifetimeMs);
  await captain.mutation(pay, { method: "qris" });
  ngonlenin.fail = () => {
    setSystemTime(Date.now() + claimTimeoutMs);
    return null;
  };
  await runDue(t);
  expect(ngonlenin.reads).toHaveLength(1);
  expect(ngonlenin.creates).toHaveLength(1);
  expect((await attempts()).at(-1)?.status).toBe("failed");
});

it("matches the first imported transaction and retains its expected amount across seasons", async () => {
  const { t, ngonlenin, row, id, attempts } = await pending();
  const { id: paymentId, ...copy } = row;
  await t.run(async (db) => {
    await db.insert(leaguePayments).values({ ...copy, creationTime: row.creationTime - 1, season: "prior", reference: "TLFIRST", amount: 100000 });
    await db.update(leaguePayments).set({ updatedAt: Date.now() }).where(eq(leaguePayments.id, paymentId));
  });
  ngonlenin.pay(id, 120000);
  await webhook(t, paidEvent(id));
  const list = await (await staff(t)).query(staffPayments, { search: "", status: "all", page: 1, pageSize: 25 });
  expect(list.unmatched).toMatchObject([{ outcome: "mismatch", expected: 100000, amount: 120000 }]);
  expect((await attempts()).find((attempt) => attempt.id === paymentId)?.status).toBe("pending");
});

it("keeps a webhook received before the delta import and confirms the imported attempt by poll", async () => {
  const { t, ngonlenin, id, row, captain } = await pending();
  await t.run((db) => db.delete(leaguePayments).where(eq(leaguePayments.id, row.id)));
  ngonlenin.pay(id);
  expect((await webhook(t, paidEvent(id))).status).toBe(200);
  expect(await webhookEvents(t)).toMatchObject([{ outcome: "unmatched" }]);
  await t.run((db) => db.insert(leaguePayments).values(row));
  setSystemTime(Date.now() + minute);
  await t.action(poll, {});
  await t.action(poll, {});
  expect(await captain.query(current, {})).toMatchObject({ status: "paid" });
  const log = await t.run((db) => db.select().from(leaguePaymentLog).where(eq(leaguePaymentLog.kind, "paid")));
  expect(log).toMatchObject([{ paymentId: row.id, source: "poll" }]);
});

it("shows the captain a failed attempt without exposing the provider error", async () => {
  const { t, ngonlenin, id, captain } = await pending();
  ngonlenin.pay(id, 150000);
  await webhook(t, paidEvent(id));
  const result = await captain.query(current, {});
  expect(result).toMatchObject({ status: "failed" });
  expect(result).not.toHaveProperty("error");
});
