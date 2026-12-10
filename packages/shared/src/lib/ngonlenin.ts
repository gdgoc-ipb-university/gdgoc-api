/**
 * Ngonlenin, through which Tech League teams pay (#461, PRD 8.4, D20, ADR 0020): merchant `gdgocipb` in production and
 * `gdgocipbstaging` on staging. `NGONLENIN_API_URL` picks one of its two APIs (#755).
 *
 * - **The old API**, a base ending in `/api/v1` (`v0.ngonlenin.id`, the default), read from Ngonlenin's own code on
 *   4 December 2026. Create is `POST /payments`, with no idempotency key, so callers claim an attempt first
 *   (`convex/leaguePayments.ts`); `externalId` becomes AsteriPay's `RefNo`, so ours is random and has no dashes
 *   (`newPaymentReference`). Read is `GET /payments/:id`: `id`, `status`, `amountCents` (rupiah, despite the name),
 *   `providerPaymentTime`, `providerExpiresAt`. Statuses: `pending`, `paid`, `failed`, `cancelled`.
 * - **The merchant API**, any other base (`https://api.ngonlenin.id`, docs at `/docs`, read on 8 December 2026), for
 *   merchant `NGONLENIN_MERCHANT_ID`. Create is `POST /merchants/:id/external/payments` with our reference as
 *   `orderReference`, and is idempotent: the same reference, amount, method and bank returns the first payment (200),
 *   another is 409, and 202 means the gateway has not answered yet (`processing`, no QR). Read is
 *   `GET /merchants/:id/external/payments/:orderReference`, by our reference. Answers are `{ message, data, meta }`.
 *   Statuses add `awaiting_payment`, `awaiting_verification`, `expired`, `superseded`, `reversed` and `refunded`.
 *
 * Both take `Authorization: Bearer <key>`. Neither knows when a QRIS code expires: both read AsteriPay's
 * `TransactionExpiryDate`, which QRIS lacks, so `expiresAt` is null for QRIS (#675). Errors carry a `message`, and on
 * the merchant API a `meta.requestId` Ngonlenin can look up. Nothing here throws: each call returns `ok` with the
 * data, or the HTTP status (0 for a network failure or a timeout), a message and the request id.
 */

export const ngonleninDefaultUrl = "https://v0.ngonlenin.id/api/v1";

/** How long a call may take. Ngonlenin gives the gateway 10 seconds, so this leaves room for its own work. */
export const ngonleninTimeoutMs = 30_000;

export type NgonleninApi = "v1" | "merchant";
export type NgonleninConfig = { apiKey: string; apiUrl: string; api: NgonleninApi; merchantId: string | null };
export type NgonleninFailure = { ok: false; status: number; message: string; requestId?: string };
export type NgonleninResult<T> = { ok: true; data: T } | NgonleninFailure;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The deployment's settings from Convex env, or null without an API key, or on the merchant API without a merchant
 * id: payment is then not open. A base ending in `/api/v1` is the old API; any other is the merchant API.
 */
export function ngonleninConfig(env: { NGONLENIN_API_KEY?: string; NGONLENIN_API_URL?: string; NGONLENIN_MERCHANT_ID?: string }): NgonleninConfig | null {
  const apiKey = env.NGONLENIN_API_KEY?.trim();
  if (!apiKey) return null;
  const apiUrl = (env.NGONLENIN_API_URL?.trim() || ngonleninDefaultUrl).replace(/\/+$/, "");
  if (/\/api\/v1$/.test(apiUrl)) return { apiKey, apiUrl, api: "v1", merchantId: null };
  const merchantId = env.NGONLENIN_MERCHANT_ID?.trim() ?? "";
  return uuid.test(merchantId) ? { apiKey, apiUrl, api: "merchant", merchantId } : null;
}

/** A failure worth sending again, on the merchant API, whose create is idempotent: no answer, a 429 or a 5xx. */
export const retryable = (result: NgonleninFailure) => result.status === 0 || result.status === 429 || result.status >= 500;

/** A failure as staff read it: Ngonlenin's message, the HTTP status, and the request id to ask Ngonlenin about. */
export const failureText = (result: { status: number; message: string; requestId?: string | null }) =>
  `${result.message} (${result.status ? `HTTP ${result.status}` : "tanpa jawaban"}${result.requestId ? `, request ${result.requestId}` : ""})`;

/** Where a payment stands, from either API's status. */
export type PaymentState = "pending" | "processing" | "paid" | "failed" | "expired";
export function paymentState(status: string): PaymentState {
  if (status === "paid") return "paid";
  if (status === "pending" || status === "awaiting_payment" || status === "awaiting_verification") return "pending";
  if (status === "processing") return "processing";
  if (status === "expired" || status === "superseded") return "expired";
  return status === "failed" || status === "cancelled" || status === "reversed" || status === "refunded" ? "failed" : "pending";
}

/**
 * What the league sends, and nothing more (PRD 8.4): the amount, the method and bank, the captain's name and email, our
 * reference and the team home to come back to. No phone, metadata or teammates. The amount is the total, registration
 * fee and payment service fee together (`chargeFor`, #611), since Ngonlenin takes its fees out of it.
 */
export type CreateRequest = {
  amount: number; method: "qris" | "va"; bank?: string; customerName: string; customerEmail: string; externalId: string; returnUrl?: string;
};

export type CreatedPayment = {
  paymentTransactionId: string; status: string; amount: number; requestId: string | null;
  qrCode: string | null; vaNumber: string | null; vaBank: string | null; paymentUrl: string | null; expiresAt: number | null;
};

export type PaymentRead = { id: string; status: string; amount: number; paidAt: number | null; expiresAt: number | null };

const text = (value: unknown) => typeof value === "string" && value ? value : null;
const time = (value: unknown) => {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};
const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
/** The merchant API's whole-rupiah string, or the old API's number. */
const rupiah = (value: unknown) => typeof value === "number" ? value : typeof value === "string" && /^\d{1,15}$/.test(value) ? Number(value) : null;

async function call(config: NgonleninConfig, path: string, init: { method: "GET" | "POST"; body?: unknown }): Promise<NgonleninResult<Record<string, unknown>>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ngonleninTimeoutMs);
  let response: Response;
  let body: string;
  try {
    response = await fetch(`${config.apiUrl}${path}`, {
      method: init.method, signal: controller.signal,
      headers: { authorization: `Bearer ${config.apiKey}`, accept: "application/json", ...(init.body === undefined ? {} : { "content-type": "application/json" }) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    body = await response.text();
  } catch (cause) {
    return { ok: false, status: 0, message: controller.signal.aborted ? "Ngonlenin tidak menjawab tepat waktu." : cause instanceof Error ? cause.message : "Jaringan gagal." };
  } finally {
    clearTimeout(timer);
  }
  let json: unknown = null;
  try { json = body ? JSON.parse(body) : null; } catch { json = null; }
  const data = record(json);
  const requestId = text(record(data?.meta)?.requestId);
  const failure = (status: number, message: string): NgonleninFailure => ({ ok: false, status, message, ...(requestId ? { requestId } : {}) });
  if (!response.ok) return failure(response.status, text(data?.message) ?? `Ngonlenin menjawab ${response.status}.`);
  // The merchant API wraps its answer in `data`, next to `meta.requestId`; the old API answers bare.
  const payload = config.api === "merchant" ? record(data?.data) : data;
  if (!payload) return failure(response.status, "Jawaban Ngonlenin tidak terbaca.");
  return { ok: true, data: requestId ? { ...payload, requestId } : payload };
}

const merchantPayments = (config: NgonleninConfig) => `/merchants/${config.merchantId}/external/payments`;

/**
 * Creates a payment. On the old API `gatewayFeePaidByMerchant` stays at Ngonlenin's default, true: the gateway's fee
 * comes out of the amount, like Ngonlenin's own fee, and `chargeFor` has put both on top of the registration fee (#611).
 * The merchant API always works that way, and takes no return URL.
 */
export async function createPayment(config: NgonleninConfig, request: CreateRequest): Promise<NgonleninResult<CreatedPayment>> {
  const { amount, method, bank, customerName, customerEmail, externalId } = request;
  const result = config.api === "merchant"
    ? await call(config, merchantPayments(config), {
      method: "POST", body: { orderReference: externalId, amount: String(amount), method, ...(bank ? { bank } : {}), customer: { name: customerName, email: customerEmail } },
    })
    : await call(config, "/payments", { method: "POST", body: { ...request, gatewayFeePaidByMerchant: true } });
  if (!result.ok) return result;
  const { data } = result;
  const paymentTransactionId = text(config.api === "merchant" ? data.id : data.paymentTransactionId);
  if (!paymentTransactionId) return { ok: false, status: 200, message: "Jawaban Ngonlenin tidak memuat id pembayaran." };
  return {
    ok: true,
    data: {
      paymentTransactionId, status: text(data.status) ?? "pending", amount: rupiah(data.amount) ?? amount, requestId: text(data.requestId),
      qrCode: text(data.qrCode), vaNumber: text(data.vaNumber), vaBank: text(data.vaBank ?? data.bank), paymentUrl: text(data.paymentUrl), expiresAt: time(data.expiresAt),
    },
  };
}

/**
 * Reads one payment of the merchant: by Ngonlenin's id on the old API, by our reference on the merchant API, which
 * also finds a payment whose create answer was lost. The merchant API's read has no paid time.
 */
export async function readPayment(config: NgonleninConfig, payment: { paymentTransactionId?: string | null; reference: string }): Promise<NgonleninResult<PaymentRead>> {
  const mismatch = { ok: false as const, status: 200, message: "Jawaban Ngonlenin tidak cocok dengan pembayaran yang diminta." };
  if (config.api === "merchant") {
    if (!payment.reference) return { ok: false, status: 0, message: "Pembayaran ini tidak punya referensi." };
    const result = await call(config, `${merchantPayments(config)}/${encodeURIComponent(payment.reference)}`, { method: "GET" });
    if (!result.ok) return result;
    const { data } = result;
    const [id, amount] = [text(data.id), rupiah(data.amount)];
    if (data.orderReference !== payment.reference || !id || amount === null) return mismatch;
    return { ok: true, data: { id, status: text(data.status) ?? "unknown", amount, paidAt: null, expiresAt: time(data.expiresAt) } };
  }
  const id = payment.paymentTransactionId;
  if (!id) return { ok: false, status: 0, message: "Pembayaran ini belum punya id Ngonlenin." };
  const result = await call(config, `/payments/${encodeURIComponent(id)}`, { method: "GET" });
  if (!result.ok) return result;
  const { data } = result;
  if (text(data.id) !== id || typeof data.amountCents !== "number") return mismatch;
  return { ok: true, data: { id, status: text(data.status) ?? "unknown", amount: data.amountCents, paidAt: time(data.providerPaymentTime), expiresAt: time(data.providerExpiresAt) } };
}

/** Ngonlenin's webhook headers (`src/constants/webhook.ts`). */
export const webhookHeaders = { signature: "x-ngonlenin-signature", timestamp: "x-ngonlenin-timestamp", event: "x-ngonlenin-event" } as const;

export type PaidEvent = { paymentTransactionId: string; orderReference?: string; amount?: number; paidAt?: number; orderId?: string };
export type WebhookEvent = { kind: "test" } | { kind: "other" } | { kind: "paid"; paid: PaidEvent };

/**
 * A webhook body, from either shape Ngonlenin sends: the old flat `{ event, paymentTransactionId, amount, paidAt,
 * orderId }`, or the merchant API's `v1` envelope `{ id, type, merchantId, data: { paymentTransactionId,
 * orderReference, amount, paidAt, orderId } }`, its default. A test is `test: true` in the first and the type
 * `webhook.test` in the second. `event` is the `x-ngonlenin-event` header, when sent.
 */
export function webhookEvent(event: string | null, body: Record<string, unknown>): WebhookEvent {
  const type = event ?? text(body.type) ?? text(body.event);
  if (body.test === true || type === "webhook.test") return { kind: "test" };
  const data = record(body.data) ?? body;
  const paymentTransactionId = text(data.paymentTransactionId);
  if (type !== "payment.paid" || !paymentTransactionId) return { kind: "other" };
  const [orderReference, amount, paidAt, orderId] = [text(data.orderReference), rupiah(data.amount), time(data.paidAt), text(data.orderId)];
  return {
    kind: "paid",
    paid: { paymentTransactionId, ...(orderReference ? { orderReference } : {}), ...(amount !== null ? { amount } : {}), ...(paidAt !== null ? { paidAt } : {}), ...(orderId ? { orderId } : {}) },
  };
}

/** How far a webhook's timestamp may be from our clock, either way: WEBHOOK.md's five minutes. */
export const webhookMaxAgeSeconds = 300;

export type SignatureCheck = "ok" | "missing" | "stale" | "invalid";

const hexDigest = /^[0-9a-f]{64}$/;

async function digest(secret: string, timestamp: string, rawBody: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${rawBody}`)));
}

/**
 * Checks a webhook as WEBHOOK.md says: `x-ngonlenin-signature` is `sha256=<hex>` of HMAC-SHA256 with the endpoint's
 * `whsec_` secret over `timestamp + "." + rawBody`, and `x-ngonlenin-timestamp` (Unix seconds) is at most five minutes
 * off. The two digests are compared byte by byte without stopping early, so the time taken says nothing about where
 * they differ.
 */
export async function checkSignature(secret: string, headers: { signature: string | null; timestamp: string | null }, rawBody: string, now: number): Promise<SignatureCheck> {
  const given = headers.signature?.trim().replace(/^sha256=/, "").toLowerCase() ?? "";
  const stamp = headers.timestamp?.trim() ?? "";
  if (!given || !/^\d{1,12}$/.test(stamp)) return "missing";
  if (Math.abs(Math.floor(now / 1000) - Number(stamp)) > webhookMaxAgeSeconds) return "stale";
  const expected = await digest(secret, stamp, rawBody);
  if (!hexDigest.test(given)) return "invalid";
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= expected[i] ^ parseInt(given.slice(i * 2, i * 2 + 2), 16);
  return difference === 0 ? "ok" : "invalid";
}

/** Signs a body as Ngonlenin does, for tests and a local mock server. */
export async function signWebhook(secret: string, timestamp: number, rawBody: string) {
  return `sha256=${Array.from(await digest(secret, String(timestamp), rawBody), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
