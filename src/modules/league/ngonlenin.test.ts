import { describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { lateReadsMs, qrisLifetimeMs } from "../../../packages/shared/src/lib/league-payment";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { signWebhook } from "../../../packages/shared/src/lib/ngonlenin";
import { testConfig } from "../../../test/config";
import { leaguePayments, leaguePaymentLog } from "../../db/schema";
import { runAction } from "../../functions";
import { events, gateways, minute, paidEvent, qris, secret, webhook } from "./gateway.testing";
import { poll } from "./ngonlenin";

const setup = gateways();

async function pending(merchant = false) {
  const t = await setup(merchant ? { NGONLENIN_MERCHANT_ID: "0193f000-0000-7000-8000-00000000abcd" } : {}, merchant);
  const { ngonlenin } = t;
  const id = crypto.randomUUID(), now = Date.now(), teamId = "fixture-team";
  const expiresAt = now + qrisLifetimeMs;
  ngonlenin.payments.set(id, { id, reference: "TLfixture", amount: qris.total, method: "qris", status: "pending", expiresAt });
  await t.run((db) => db.insert(leaguePayments).values({
    teamId, season: leagueSeason, method: "qris", wave: "regular", status: "pending",
    reference: "TLfixture", paymentTransactionId: id, amount: qris.total, price: 150000, fee: qris.fee,
    createdAt: now, updatedAt: now, expiresAt, startedBy: "captain",
  }));
  return { t, ngonlenin, id, attempts: () => t.run((db) => db.select().from(leaguePayments)) };
}

it("records one paid transition when a webhook and poll arrive together", async () => {
  const { t, ngonlenin, id, attempts } = await pending();
  ngonlenin.pay(id);
  const notices: string[] = [];
  const listener = await t.database.db.$client.listen("live", (body) => { notices.push(body); });
  try {
    const [response] = await Promise.all([webhook(t, paidEvent(id)), t.action(poll, {})]);
    expect(response.status).toBe(200);
    expect(await attempts()).toMatchObject([{ status: "paid" }]);
    expect(await t.run((db) => db.select().from(leaguePaymentLog).where(eq(leaguePaymentLog.kind, "paid")))).toHaveLength(1);
    for (let i = 0; !notices.length && i < 100; i++) await Bun.sleep(10);
    expect(notices.map((body) => JSON.parse(body))).toMatchObject([{ topic: "team:fixture-team", queries: expect.arrayContaining(["leaguePayments.current"]) }]);
  } finally {
    await listener.unlisten();
  }
});

describe("the payment webhook", () => {
  it("marks the attempt paid once Ngonlenin's own read says paid for the total", async () => {
    const { t, ngonlenin, id, attempts } = await pending();
    setSystemTime(Date.now() + 5 * minute);
    ngonlenin.pay(id);
    const response = await webhook(t, paidEvent(id));
    expect(response.status).toBe(200);
    expect(ngonlenin.reads).toEqual([id]);
    expect(await attempts()).toMatchObject([{ status: "paid", confirmedVia: "webhook", paidAt: Date.now() }]);
    expect(await events(t)).toMatchObject([{ paymentTransactionId: id, outcome: "paid", readStatus: "paid", readAmount: qris.total, amount: qris.total }]);
  });

  it("refuses a bad signature, an old timestamp and a body that is not JSON, and answers 503 without a secret", async () => {
    const { t, ngonlenin, id, attempts } = await pending();
    ngonlenin.pay(id);
    expect((await webhook(t, paidEvent(id), { key: "whsec_wrong" })).status).toBe(400);
    expect(await (await webhook(t, paidEvent(id), { age: 301 })).json()).toEqual({ error: "stale_timestamp" });
    const unsigned = await t.fetch("/league/payments/ngonlenin", { method: "POST", body: JSON.stringify(paidEvent(id)) });
    expect(unsigned.status).toBe(400);
    expect((await t.fetch("/league/payments/ngonlenin", { method: "POST", body: "x".repeat(16385) })).status).toBe(413);
    const stamp = Math.floor(Date.now() / 1000);
    const notJson = await t.fetch("/league/payments/ngonlenin", { method: "POST", body: "paid", headers: { "x-ngonlenin-signature": await signWebhook(secret, stamp, "paid"), "x-ngonlenin-timestamp": String(stamp) } });
    expect(notJson.status).toBe(400);
    const off = await setup({ NGONLENIN_WEBHOOK_SECRET: "" });
    expect((await webhook(off, paidEvent(id))).status).toBe(503);
    expect(ngonlenin.reads).toEqual([]);
    expect(await events(t)).toEqual([]);
    expect(await attempts()).toMatchObject([{ status: "pending" }]);
  });

  for (const merchant of [false, true]) {
    it(`authenticates the original UTF-8 bytes of a ${merchant ? "merchant" : "flat"} webhook`, async () => {
      const merchantId = crypto.randomUUID();
      const t = await setup({ NGONLENIN_MERCHANT_ID: merchantId }, merchant);
      const paid = { ...paidEvent(crypto.randomUUID()), orderReference: "TLfixture", note: "é\ufffd" };
      const raw = JSON.stringify(merchant ? { type: "payment.paid", merchantId, data: paid } : paid, null, 2);
      const stamp = Math.floor(Date.now() / 1000);
      const headers = {
        "content-type": "application/json", "x-ngonlenin-timestamp": String(stamp),
        "x-ngonlenin-signature": await signWebhook(secret, stamp, raw),
      };
      const send = (body: string | Uint8Array<ArrayBuffer>) => t.fetch("/league/payments/ngonlenin", { method: "POST", headers, body });
      // A lossy decoder would turn both alterations back into the signed string.
      const malformed = new TextEncoder().encode(raw.replace("\ufffd", "~"));
      malformed[malformed.indexOf(0x7e)] = 0xff;
      for (const body of [`\ufeff${raw}`, malformed, JSON.stringify(JSON.parse(raw))]) {
        expect((await send(body)).status).toBe(400);
      }
      expect(await events(t)).toEqual([]);
      expect(t.ngonlenin.reads).toEqual([]);
      expect((await send(raw)).status).toBe(200);
      expect(t.ngonlenin.reads).toEqual([merchant ? paid.orderReference : paid.paymentTransactionId]);
      expect(await events(t)).toMatchObject([{ outcome: "unmatched" }]);
    });
  }

  it("processes a payment once: a replay is answered without reading or writing again", async () => {
    const { t, ngonlenin, id } = await pending();
    ngonlenin.pay(id);
    await webhook(t, paidEvent(id));
    const again = await webhook(t, paidEvent(id));
    expect(await again.json()).toEqual({ ok: true, duplicate: true });
    expect(ngonlenin.reads).toHaveLength(1);
    expect(await events(t)).toHaveLength(1);
  });

  it("does not mark a team paid for another amount, and leaves it for staff", async () => {
    const { t, ngonlenin, id, attempts } = await pending();
    // Paid for the registration fee alone, without the service fee: not the total asked for.
    ngonlenin.pay(id, 150000);
    // The webhook's own amount is not trusted either: only the read counts.
    await webhook(t, paidEvent(id, qris.total));
    expect(await attempts()).toMatchObject([{ status: "failed", error: "Ngonlenin mencatat lunas Rp150.000, bukan Rp154.959." }]);
    expect(await events(t)).toMatchObject([{ outcome: "mismatch", readAmount: 150000 }]);
  });

  it("waits for polling when the read does not say paid yet", async () => {
    const { t, ngonlenin, id, attempts } = await pending();
    await webhook(t, paidEvent(id));
    expect(await events(t)).toMatchObject([{ outcome: "unconfirmed", readStatus: "pending" }]);
    expect(await attempts()).toMatchObject([{ status: "pending" }]);
    ngonlenin.pay(id);
    setSystemTime(Date.now() + minute);
    await t.action(poll, {});
    expect(await attempts()).toMatchObject([{ status: "paid", confirmedVia: "poll" }]);
  });

  it("keeps a paid payment no attempt knows as unmatched, for staff", async () => {
    const { t, ngonlenin } = await pending();
    // As when the create answer was lost: Ngonlenin has the payment, the league never stored its id.
    ngonlenin.payments.set("tx-lost", { id: "tx-lost", status: "paid", amount: 150000, method: "qris", expiresAt: Date.now() + 60 * minute, paidAt: Date.now() });
    expect((await webhook(t, paidEvent("tx-lost"))).status).toBe(200);
    expect(await events(t)).toMatchObject([{ paymentTransactionId: "tx-lost", outcome: "unmatched", readStatus: "paid", readAmount: 150000 }]);
  });

  it("answers the dashboard's test webhook and store sales without treating them as league payments", async () => {
    const { t, ngonlenin } = await pending();
    const test = await webhook(t, { ...paidEvent("00000000-0000-0000-0000-000000000000", 100000), test: true });
    expect(await test.json()).toEqual({ ok: true, test: true });
    const sale = await webhook(t, { ...paidEvent("tx-order"), orderId: "0193f000-aaaa-7000-8000-000000000001" });
    expect(await sale.json()).toEqual({ ok: true, ignored: true });
    expect(ngonlenin.reads).toEqual([]);
    expect(await events(t)).toMatchObject([{ paymentTransactionId: "tx-order", outcome: "ignored", orderId: "0193f000-aaaa-7000-8000-000000000001" }]);
    expect((await webhook(t, paidEvent("tx-1"), { event: "payment.refunded" })).status).toBe(200);
    expect(await events(t)).toHaveLength(1);
  });
});
describe("polling pending payments", () => {
  it.each([false, true])("expires a missing payment exactly once at the final read, but a later paid webhook wins (merchant: %s)", async (merchant) => {
    const { t, ngonlenin, id, attempts } = await pending(merchant);
    const [row] = await attempts();
    const payment = ngonlenin.payments.get(id)!;
    ngonlenin.payments.delete(id);
    const log = () => t.run((db) => db.select().from(leaguePaymentLog).where(eq(leaguePaymentLog.paymentId, row.id)));
    setSystemTime(row.expiresAt! + lateReadsMs - 1);
    await t.action(poll, {});
    expect(await attempts()).toEqual([row]);
    expect(await log()).toEqual([]);

    setSystemTime(Date.now() + 1);
    await t.action(poll, {});
    const [expired] = await attempts();
    expect(expired).toMatchObject({ status: "expired", checkedAt: Date.now(), error: expect.stringContaining("Ngonlenin tidak menemukan") });
    setSystemTime(Date.now() + minute);
    await t.action(poll, {});
    const lookup = merchant ? row.reference : id;
    expect(ngonlenin.reads).toEqual([lookup, lookup]);
    expect(await log()).toMatchObject([{ kind: "expired", key: `expired:${row.id}`, actor: "system", source: "poll",
      statusBefore: "pending", statusAfter: "expired", reason: expired.error, amountRead: null }]);

    ngonlenin.payments.set(id, payment);
    ngonlenin.pay(id);
    expect((await webhook(t, paidEvent(id))).status).toBe(200);
    expect(await attempts()).toMatchObject([{ status: "paid", confirmedVia: "webhook", error: null }]);
    expect((await log()).filter(event => event.kind === "expired")).toHaveLength(1);
  });

  it("leaves final HTTP failures, mismatched replies, timeouts and network errors for the next poll", async () => {
    const { t, ngonlenin, id, attempts } = await pending();
    const [row] = await attempts();
    setSystemTime(row.expiresAt! + lateReadsMs);
    for (const status of [500, 401, 403, 429, 200]) {
      ngonlenin.fail = () => Response.json({ id: "other", amountCents: row.amount, status: "paid" }, { status });
      await t.action(poll, {});
      expect(await attempts()).toEqual([row]);
      setSystemTime(Date.now() + minute);
    }
    ngonlenin.fail = null;
    const offline = spyOn(globalThis, "fetch").mockRejectedValueOnce(new DOMException("Timed out", "TimeoutError"))
      .mockRejectedValueOnce(new TypeError("Network unreachable"));
    try {
      for (let i = 0; i < 2; i++) {
        await t.action(poll, {});
        expect(await attempts()).toEqual([row]);
        setSystemTime(Date.now() + minute);
      }
    } finally { offline.mockRestore(); }
    expect(await t.run((db) => db.select().from(leaguePaymentLog))).toEqual([]);
    ngonlenin.pay(id);
    await t.action(poll, {});
    expect(await attempts()).toMatchObject([{ status: "paid", confirmedVia: "poll" }]);
  });

  it("marks a payment paid within a minute without any webhook", async () => {
    const { t, ngonlenin, id, attempts } = await pending();
    await t.action(poll, {});
    expect(await attempts()).toMatchObject([{ status: "pending", checkedAt: Date.now() }]);
    setSystemTime(Date.now() + 20 * minute);
    ngonlenin.pay(id);
    setSystemTime(Date.now() + minute);
    await t.action(poll, {});
    expect(await attempts()).toMatchObject([{ status: "paid", confirmedVia: "poll", paidAt: Date.now() - minute }]);
    expect(ngonlenin.reads).toEqual([id, id]);
  });

  it("reads until ten minutes after expiry, then marks it expired", async () => {
    const { t, ngonlenin, id, attempts } = await pending();
    setSystemTime(Date.now() + qrisLifetimeMs + lateReadsMs - 1);
    await t.action(poll, {});
    expect(ngonlenin.reads).toEqual([id]);
    expect(await attempts()).toMatchObject([{ status: "pending" }]);
    setSystemTime(Date.now() + 1);
    await t.action(poll, {});
    expect(ngonlenin.reads).toEqual([id, id]);
    expect(await attempts()).toMatchObject([{ status: "expired" }]);
    // Expired attempts are not read again.
    setSystemTime(Date.now() + minute);
    await t.action(poll, {});
    expect(ngonlenin.reads).toEqual([id, id]);
  });

  it("still counts a payment the gateway confirms after it expired", async () => {
    const { t, ngonlenin, id, attempts } = await pending();
    setSystemTime(Date.now() + 62 * minute);
    await t.action(poll, {});
    expect(await attempts()).toMatchObject([{ status: "expired" }]);
    ngonlenin.pay(id);
    await webhook(t, paidEvent(id));
    expect(await attempts()).toMatchObject([{ status: "paid", confirmedVia: "webhook" }]);
  });

  it("fails a payment Ngonlenin failed or cancelled, and does nothing without a key", async () => {
    const { t, ngonlenin, id, attempts } = await pending();
    await runAction({ db: t.database.db, config: testConfig() }, null, poll, {});
    expect(ngonlenin.reads).toEqual([]);
    ngonlenin.payments.get(id)!.status = "cancelled";
    await t.action(poll, {});
    expect(await attempts()).toMatchObject([{ status: "failed", error: "Ngonlenin: cancelled." }]);
  });

  it("keeps trying when a read fails", async () => {
    const { t, ngonlenin, id, attempts } = await pending();
    ngonlenin.fail = () => new Response("Bad gateway", { status: 502 });
    setSystemTime(Date.now() + 62 * minute);
    await t.action(poll, {});
    expect(await attempts()).toMatchObject([{ status: "pending" }]);
    ngonlenin.fail = null;
    ngonlenin.pay(id);
    setSystemTime(Date.now() + minute);
    await t.action(poll, {});
    expect(await attempts()).toMatchObject([{ status: "paid", confirmedVia: "poll" }]);
  });
});
