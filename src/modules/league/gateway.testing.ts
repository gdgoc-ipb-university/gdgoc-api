import { afterEach } from "bun:test";
import { signWebhook } from "../../../packages/shared/src/lib/ngonlenin";
import { chargeFor } from "../../../packages/shared/src/lib/league-payment";
import { testConfig } from "../../../test/config";
import { createApp } from "../../app";
import { leaguePaymentEvents } from "../../db/schema";
import { leagueTests } from "./teams.testing";

export const minute = 60_000;
export const qris = chargeFor(150000, "qris");
type FakePayment = { id: string; status: string; amount: number; method: string; expiresAt: number; paidAt?: number; reference?: string; bank?: string };

/**
 * A Ngonlenin that keeps its payments in memory. The old API answers create like `Payment.Create.run` and read like
 * `getByIdForApiKey`; the merchant API (#755) like `initiateExternalPayment` and `findExternalPayment`, idempotent by
 * `orderReference`, with each new payment in `merchantStatus`. `fail` may answer a call instead, or return null to let
 * it through.
 */
function fakeNgonlenin() {
  const payments = new Map<string, FakePayment>();
  const server = { payments, creates: [] as Record<string, unknown>[], reads: [] as string[], fail: null as null | (() => Response | null), merchantStatus: "awaiting_payment" };
  const merchantView = (payment: FakePayment) => ({
    id: payment.id, orderReference: payment.reference, amount: String(payment.amount), currency: "idr", status: payment.status, method: payment.method,
    qrCode: payment.method === "qris" && payment.status !== "processing" ? `00020101021226${payment.id}6304ABCD` : null, paymentUrl: null,
    vaNumber: payment.method === "va" && payment.status !== "processing" ? "8808200000000000" : null, bank: payment.bank ?? null, expiresAt: null,
  });
  const envelope = (data: object, status: number) => Response.json({ message: "ok", data, meta: { requestId: `req-${server.creates.length}` } }, { status });
  const service = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url);
    if (request.headers.get("authorization") !== "Bearer ngk_test") return Response.json({ code: "UNAUTHORIZED", message: "API key tidak valid" }, { status: 401 });
    const failed = server.fail?.();
    if (failed) return failed;
    const external = /^\/merchants\/([^/]+)\/external\/payments\/?([^/]*)$/.exec(url.pathname);
    if (external && request.method === "POST") {
      const body = JSON.parse(await request.text());
      server.creates.push(body);
      const first = [...payments.values()].find((payment) => payment.reference === body.orderReference);
      if (first) return first.amount === Number(body.amount) && first.method === body.method ? envelope(merchantView(first), 200) : Response.json({ message: "Order reference already used" }, { status: 409 });
      const id = `0193a1b2-0000-7000-8000-${String(payments.size + 1).padStart(12, "0")}`;
      const payment = { id, reference: body.orderReference, status: server.merchantStatus, amount: Number(body.amount), method: body.method, bank: body.bank, expiresAt: Date.now() + 60 * minute };
      payments.set(id, payment);
      return envelope(merchantView(payment), payment.status === "processing" ? 202 : 201);
    }
    if (external) {
      const reference = decodeURIComponent(external[2]);
      server.reads.push(reference);
      const payment = [...payments.values()].find((item) => item.reference === reference);
      return payment ? envelope(merchantView(payment), 200) : Response.json({ message: "External payment not found", data: {}, meta: { requestId: "req-404" } }, { status: 404 });
    }
    if (request.method === "POST" && url.pathname === "/api/v1/payments") {
      const body = JSON.parse(await request.text());
      server.creates.push(body);
      const id = `0193a1b2-0000-7000-8000-${String(server.creates.length).padStart(12, "0")}`;
      const expiresAt = Date.now() + 60 * minute;
      payments.set(id, { id, status: "pending", amount: body.amount, method: body.method, expiresAt });
      return Response.json({
        paymentTransactionId: id, status: "pending", provider: "asteripay", amount: body.amount, method: body.method,
        ...(body.method === "qris" ? { qrCode: `00020101021226${id}6304ABCD` } : { vaNumber: `8808${server.creates.length}`.padEnd(16, "0"), vaBank: body.bank }),
        // Like both of Ngonlenin's APIs, no expiry for QRIS: AsteriPay sends none (#675).
        ...(body.method === "qris" ? {} : { expiresAt: new Date(expiresAt).toISOString() }),
      });
    }
    const id = /^\/api\/v1\/payments\/([^/]+)$/.exec(url.pathname)?.[1];
    const payment = id && payments.get(decodeURIComponent(id));
    if (request.method === "GET" && id) server.reads.push(decodeURIComponent(id));
    if (!payment) return Response.json({ code: "NOT_FOUND", message: "Transaksi tidak ditemukan" }, { status: 404 });
    return Response.json({
      id: payment.id, status: payment.status, amountCents: payment.amount, provider: "asteripay", providerPaymentMethod: payment.method,
      providerPaymentTime: payment.paidAt ? new Date(payment.paidAt).toISOString() : null, providerExpiresAt: new Date(payment.expiresAt).toISOString(),
    });
  } });
  return Object.assign(server, {
    origin: service.url.origin,
    stop: () => service.stop(true),
    /** The payer pays at the gateway: Ngonlenin's row turns paid (its webhook is the test's to send). */
    pay(id: string, amount?: number) { const payment = payments.get(id)!; payment.status = "paid"; payment.paidAt = Date.now(); if (amount) payment.amount = amount; return payment; },
  });
}

export function gateways() {
  const init = leagueTests();
  const active: ReturnType<typeof fakeNgonlenin>[] = [];
  afterEach(() => { for (const service of active.splice(0)) service.stop(); });
  return async (extra: Record<string, string> = {}, merchant = false) => {
    const ngonlenin = fakeNgonlenin();
    active.push(ngonlenin);
    const env = { NGONLENIN_WEBHOOK_SECRET: secret, NGONLENIN_API_KEY: "ngk_test", LEAGUE_URL: "https://league.example.com",
      NGONLENIN_API_URL: ngonlenin.origin + (merchant ? "" : "/api/v1"), APPRECIATION_ADMIN_EMAILS: "owner@example.com", ...extra };
    const t = await init(env);
    const config = testConfig(env);
    const app = createApp({ db: t.database.db, config });
    await app.modules;
    return Object.assign(t, { config, ngonlenin,
      fetch: (path: string, init: RequestInit) => app.handle(new Request(config.siteUrl + path, init)),
    });
  };
}

export type Test = Awaited<ReturnType<ReturnType<typeof gateways>>>;
export const secret = "whsec_test";
/** Sends Ngonlenin's `payment.paid` webhook for a payment, signed now unless told otherwise. */
export async function webhook(t: Test, body: Record<string, unknown>, { key = secret, age = 0, event = "payment.paid" } = {}) {
  const raw = JSON.stringify(body);
  const stamp = Math.floor(Date.now() / 1000) - age;
  return t.fetch("/league/payments/ngonlenin", {
    method: "POST", body: raw,
    headers: { "content-type": "application/json", "x-ngonlenin-signature": await signWebhook(key, stamp, raw), "x-ngonlenin-timestamp": String(stamp), "x-ngonlenin-event": event },
  });
}
export const paidEvent = (id: string, amount = qris.total) => ({ event: "payment.paid", paymentTransactionId: id, status: "paid", amount, merchantId: "m-gdgoc", orderId: null, paidAt: new Date().toISOString() });
export const events = (t: Test) => t.run((db) => db.select().from(leaguePaymentEvents));
