import type { Static } from "@sinclair/typebox";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { t } from "elysia";
import { leaguePayments, leaguePaymentEvents } from "../../db/schema";
import { action, mutation, query, runMutation, type FunctionDeps, type MutationCtx } from "../../functions";
import { paidAttempt } from "./mine";
import { logPayment } from "./payment-log";
import { notifyTeam } from "./teams";
import { lateReadsMs } from "../../../packages/shared/src/lib/league-payment";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { checkSignature, paymentState, readPayment, webhookEvent, webhookHeaders } from "../../../packages/shared/src/lib/ngonlenin";

export const webhookPath = "/league/payments/ngonlenin";
/** The largest webhook body read; Ngonlenin's is about 250 bytes. */
const maxBody = 16 * 1024;

const read = t.Union([t.Null(), t.Literal(404), t.Object({ status: t.String(), amount: t.Number(), paidAt: t.Union([t.Number(), t.Null()]) })]);
type Read = Static<typeof read>;

async function paymentRow({ db }: MutationCtx, id: string) {
  const [row] = await db.select().from(leaguePayments).where(eq(leaguePayments.id, id));
  return row;
}

export function notifyPayment(ctx: MutationCtx, teamId: string) {
  return notifyTeam(ctx, teamId, ["leaguePayments.current", "leagueDocuments.current", "leagueSubmissions.current", "leagueWithdrawals.current"]);
}

export function readOf(result: Awaited<ReturnType<typeof readPayment>>): Read {
  if (!result.ok) return result.status === 404 ? 404 : null;
  const { status, amount, paidAt } = result.data;
  return { status, amount, paidAt };
}

export const finalRead = (expiresAt: number | null, now: number) => expiresAt !== null && now >= expiresAt + lateReadsMs;
const rupiah = (amount: number) => `Rp${amount.toLocaleString("id-ID")}`;

/**
 * Applies one read of Ngonlenin's payment to its attempt: paid for the attempt's amount marks it paid, however it was
 * before (a payment confirmed late, after it expired, still counts); paid for another amount fails it for staff to look
 * at; failed, cancelled, reversed or refunded fails it; expired or superseded expires it. `final` is the read after
 * expiry plus the late-read window: still pending or not found (404) there means expired. An earlier 404
 * can be a create not visible yet. Every other read failure (null) leaves the attempt for the next poll.
 * The merchant API's read has no paid time, so the webhook's `paidAt` stands in for it.
 *
 * A team is settled once (#675): its paid state is its earliest paid attempt (`paidAttempt`). Should a second code of
 * the same team be paid too, as when an old QR is paid while a new one is made, that attempt is still recorded paid,
 * with a reason telling staff to return it, and changes nothing for the team.
 *
 * Each change of status is one event in the payment log (#838); a read that changes nothing is not logged.
 */
async function settleAttempt(ctx: MutationCtx, row: typeof leaguePayments.$inferSelect, result: Read, via: "webhook" | "poll", final: boolean, paidAt?: number) {
  if (row.status === "paid") return "paid" as const;
  const now = Date.now();
  if (!result || (result === 404 && (!final || row.status !== "pending"))) return "unconfirmed" as const;
  const checked = { checkedAt: now, updatedAt: now };
  const log = { attempt: row, actor: "ngonlenin" as const, source: via, statusBefore: row.status,
    ...(result === 404 ? {} : { amountRead: result.amount, readStatus: result.status }) };
  const state = result === 404 ? null : paymentState(result.status);
  if (result !== 404 && state === "paid") {
    if (result.amount !== row.amount) {
      const error = `Ngonlenin mencatat lunas ${rupiah(result.amount)}, bukan ${rupiah(row.amount)}.`;
      await ctx.db.update(leaguePayments).set({ ...checked, status: "failed", error }).where(eq(leaguePayments.id, row.id));
      await notifyPayment(ctx, row.teamId);
      if (row.status !== "failed" || row.error !== error) await logPayment(ctx, { ...log, kind: "failed", statusAfter: "failed", reason: error, problem: "mismatch", key: `fail:${row.id}` });
      return "mismatch" as const;
    }
    const earlier = await paidAttempt(ctx, row.teamId);
    const reason = earlier ? `Pembayaran kedua: tim ini sudah lunas lewat ${earlier.reference}. Kembalikan ${rupiah(row.amount)} ke kapten.` : undefined;
    await ctx.db.update(leaguePayments).set({ ...checked, status: "paid", paidAt: result.paidAt ?? paidAt ?? now, confirmedVia: via, error: null, ...(reason ? { reason } : {}) }).where(eq(leaguePayments.id, row.id));
    await notifyPayment(ctx, row.teamId);
    await logPayment(ctx, { ...log, kind: "paid", statusAfter: "paid", reason, ...(earlier ? { problem: "twice" as const } : {}), key: `paid:${row.id}` });
    return "paid" as const;
  }
  if (row.status === "pending" && result !== 404 && state === "failed") {
    const error = `Ngonlenin: ${result.status}.`;
    await ctx.db.update(leaguePayments).set({ ...checked, status: "failed", error }).where(eq(leaguePayments.id, row.id));
    await notifyPayment(ctx, row.teamId);
    await logPayment(ctx, { ...log, kind: "failed", statusAfter: "failed", reason: error, problem: "failed", key: `fail:${row.id}` });
  } else if (row.status === "pending" && (state === "expired" || final)) {
    const reason = result === 404 ? "Ngonlenin tidak menemukan pembayaran ini." : undefined;
    await ctx.db.update(leaguePayments).set({ ...checked, status: "expired", error: reason }).where(eq(leaguePayments.id, row.id));
    await notifyPayment(ctx, row.teamId);
    await logPayment(ctx, { ...log, kind: "expired", actor: state === "expired" ? "ngonlenin" : "system", statusAfter: "expired", reason, key: `expired:${row.id}` });
  } else {
    await ctx.db.update(leaguePayments).set(checked).where(eq(leaguePayments.id, row.id));
  }
  return "unconfirmed" as const;
}

/**
 * Records a `payment.paid` webhook once per `paymentTransactionId`, so a delivery the merchant API retries is answered
 * as a duplicate. Returns null for a replay, else the event and the attempt it names, by Ngonlenin's id or, on the
 * merchant API, by our reference (which also gives the id to an attempt whose create answer was lost). A store sale
 * (`orderId`) that names no attempt is recorded as ignored and needs no read. A replay of a league payment is one
 * event in the payment log (#838).
 */
export const receive = mutation({
  internal: true,
  args: t.Object({ paymentTransactionId: t.String(), orderReference: t.Optional(t.String()), amount: t.Optional(t.Number()), paidAt: t.Optional(t.Number()), orderId: t.Optional(t.String()) }),
  handler: async (ctx, { orderReference, ...args }) => {
    const [seen] = await ctx.db.select().from(leaguePaymentEvents)
      .where(eq(leaguePaymentEvents.paymentTransactionId, args.paymentTransactionId)).orderBy(leaguePaymentEvents.creationTime, leaguePaymentEvents.id).limit(1);
    if (seen) {
      const attempt = seen.paymentId && await paymentRow(ctx, seen.paymentId);
      if (seen.outcome !== "ignored") {
        await logPayment(ctx, { ...(attempt ? { attempt } : {}), kind: "webhook", actor: "ngonlenin", source: "webhook", transactionId: args.paymentTransactionId, webhookOutcome: "duplicate", amountRead: args.amount });
      }
      return null;
    }
    const [matched] = await ctx.db.select().from(leaguePayments)
      .where(eq(leaguePayments.paymentTransactionId, args.paymentTransactionId)).orderBy(leaguePayments.creationTime, leaguePayments.id).limit(1);
    const attempt = matched ?? (orderReference ? (await ctx.db.select().from(leaguePayments)
      .where(eq(leaguePayments.reference, orderReference)).orderBy(leaguePayments.creationTime, leaguePayments.id).limit(1))[0] : null);
    if (attempt && !attempt.paymentTransactionId) await ctx.db.update(leaguePayments).set({ paymentTransactionId: args.paymentTransactionId }).where(eq(leaguePayments.id, attempt.id));
    const outcome = !attempt && args.orderId ? "ignored" as const : "received" as const;
    const [{ eventId }] = await ctx.db.insert(leaguePaymentEvents).values({ ...args, receivedAt: Date.now(), outcome, ...(attempt ? { paymentId: attempt.id } : {}) }).returning({ eventId: leaguePaymentEvents.id });
    return { eventId, ignored: outcome === "ignored", reference: attempt?.reference ?? orderReference ?? "" };
  },
});

/**
 * Settles a webhook's attempt with Ngonlenin's read, or keeps an id no attempt has as unmatched, for staff. The webhook
 * is one event in the payment log (#838), at the time it came, before any change it made.
 */
export const resolve = mutation({
  internal: true,
  args: t.Object({ eventId: t.String(), read }),
  handler: async (ctx, { eventId, read: answer }) => {
    const result = answer === 404 ? null : answer; // Webhook reads are never final.
    const [event] = await ctx.db.select().from(leaguePaymentEvents).where(eq(leaguePaymentEvents.id, eventId));
    if (!event) return;
    const readFields = result ? { readStatus: result.status, readAmount: result.amount } : {};
    const attempt = event.paymentId && await paymentRow(ctx, event.paymentId);
    const outcome = attempt ? await settleAttempt(ctx, attempt, result, "webhook", false, event.paidAt ?? undefined) : "unmatched";
    await ctx.db.update(leaguePaymentEvents).set({ outcome, ...readFields }).where(eq(leaguePaymentEvents.id, eventId));
    await logPayment(ctx, {
      ...(attempt ? { attempt } : { season: leagueSeason }), kind: "webhook", at: event.receivedAt, actor: "ngonlenin", source: "webhook", transactionId: event.paymentTransactionId,
      webhookOutcome: outcome, amountRead: result?.amount ?? event.amount, readStatus: result?.status,
      ...(outcome === "mismatch" || outcome === "unmatched" ? { problem: outcome } : {}), key: `webhook:${eventId}`,
    });
  },
});

/**
 * Ngonlenin's `payment.paid` webhook (WEBHOOK.md), in either body shape (`webhookEvent`). Without
 * `NGONLENIN_WEBHOOK_SECRET` it answers 503. A missing, wrong or more than five minutes old signature gets 400, as
 * WEBHOOK.md asks; so does a body that isn't JSON. The dashboard's test webhook and other events get 200 and change
 * nothing. A payment is processed once: Ngonlenin's read decides.
 */
const reply = (status: number, body: object) => Response.json(body, { status });
export async function webhook(ctx: FunctionDeps, request: Request) {
  const secret = ctx.config.ngonleninWebhookSecret;
  if (Number(request.headers.get("content-length")) > maxBody) return reply(413, { error: "too_large" });
  if (!secret) return reply(503, { error: "unavailable" });
  const bodyBytes = new Uint8Array(maxBody);
  let size = 0;
  const reader = request.body?.getReader();
  if (reader) {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (size + value.byteLength > maxBody) {
        await reader.cancel();
        return reply(413, { error: "too_large" });
      }
      bodyBytes.set(value, size);
      size += value.byteLength;
    }
  }
  // The shared verifier re-encodes the text. Never strip a BOM or replace invalid bytes before authenticating it.
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bodyBytes.subarray(0, size));
  } catch {
    return reply(400, { error: "invalid_signature" });
  }
  const check = await checkSignature(secret, { signature: request.headers.get(webhookHeaders.signature), timestamp: request.headers.get(webhookHeaders.timestamp) }, raw, Date.now());
  if (check !== "ok") return reply(400, { error: check === "stale" ? "stale_timestamp" : "invalid_signature" });
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return reply(400, { error: "bad_request" }); }
  const event = webhookEvent(request.headers.get(webhookHeaders.event), body && typeof body === "object" ? body as Record<string, unknown> : {});
  if (event.kind === "test") return reply(200, { ok: true, test: true });
  if (event.kind !== "paid") return reply(200, { ok: true, ignored: true });
  const received = await runMutation(ctx, null, receive, event.paid);
  if (!received) return reply(200, { ok: true, duplicate: true });
  if (received.ignored) return reply(200, { ok: true, ignored: true });
  const config = ctx.config.ngonlenin;
  const payment = { paymentTransactionId: event.paid.paymentTransactionId, reference: received.reference };
  await runMutation(ctx, null, resolve, { eventId: received.eventId, read: config ? readOf(await readPayment(config, payment)) : null });
  return reply(200, { ok: true });
}

/**
 * Pending attempts to read at `now`, oldest read first: each until `lateReadsMs` after it expires, the read past that
 * being its last (`final`).
 */
export const due = query({
  internal: true,
  args: t.Object({ now: t.Number() }),
  handler: async (ctx, { now }) => {
    const rows = await ctx.db.select().from(leaguePayments).where(and(eq(leaguePayments.status, "pending"),
      isNotNull(leaguePayments.paymentTransactionId), isNotNull(leaguePayments.expiresAt)))
      .orderBy(sql`${leaguePayments.checkedAt} nulls first`, leaguePayments.expiresAt, leaguePayments.id).limit(200);
    return rows
      .map((row) => ({ id: row.id, paymentTransactionId: row.paymentTransactionId!, reference: row.reference, final: finalRead(row.expiresAt, now) }));
  },
});

/** Applies a read to an attempt, for the poll and for the check before a new code (`leaguePayments.create`). */
export const settle = mutation({
  internal: true,
  args: t.Object({ paymentId: t.String(), read, final: t.Boolean() }),
  handler: async (ctx, { paymentId, read: result, final }) => {
    const row = await paymentRow(ctx, paymentId);
    return row ? await settleAttempt(ctx, row, result, "poll", final) : null;
  },
});

/**
 * Every minute (crons.ts): reads each pending payment at Ngonlenin until ten minutes after it expires, so a lost
 * webhook only delays "Terdaftar". Ten reads at a time.
 */
export const poll = action({
  internal: true,
  args: t.Object({}),
  handler: async (ctx) => {
    const config = ctx.config.ngonlenin;
    if (!config) return;
    const rows = await ctx.runQuery(due, { now: Date.now() });
    for (let start = 0; start < rows.length; start += 10) {
      await Promise.all(rows.slice(start, start + 10).map(async (row) => {
        const result = readOf(await readPayment(config, row));
        await ctx.runMutation(settle, { paymentId: row.id, read: result, final: row.final });
      }));
    }
  },
});
