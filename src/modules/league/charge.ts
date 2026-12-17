import { and, desc, eq } from "drizzle-orm";
import { t } from "elysia";
import { authUser, leaguePayments, leagueTeams, leagueParticipants } from "../../db/schema";
import { action, query, mutation, runAction, type QueryCtx } from "../../functions";
import { unique } from "../../db/unique";
import type { JobHandler } from "../../jobs/handlers";
import { participantAccess } from "../access/permissions";
import { logPayment } from "./payment-log";
import { paidAttempt } from "./mine";
import { myTeam } from "./manage";
import { finalRead, notifyPayment, readOf, settle } from "./ngonlenin";
import { membershipOf, requireNoMaintenance } from "./teams";
import { fail } from "./writer";
import { amountDue, chargeFor, chargeOf, defaultExpiryMs, isLive, isVaBank, maxAttemptsPerHour, newPaymentReference, qrisLifetimeMs, vaBanksFor } from "../../../packages/shared/src/lib/league-payment";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { wibLabel } from "../../../packages/shared/src/lib/league-time";
import { createPayment, failureText, paymentState, readPayment, retryable } from "../../../packages/shared/src/lib/ngonlenin";
import { payByOf, paymentOpen } from "../../../packages/shared/src/lib/tech-league";

async function attemptOf({ db }: QueryCtx, paymentId: string) {
  const [row] = await db.select().from(leaguePayments).where(eq(leaguePayments.id, paymentId));
  return row;
}

export function attemptsOf({ db }: QueryCtx, teamId: string) {
  return db.select().from(leaguePayments).where(eq(leaguePayments.teamId, teamId))
    .orderBy(desc(leaguePayments.createdAt), desc(leaguePayments.creationTime), desc(leaguePayments.id));
}

/**
 * The captain pays (PRD 8.4): claims the team's one active attempt and asks Ngonlenin for a payment in the background,
 * for the registration fee and the payment service fee on top (`chargeFor`, #611), so the chapter nets the fee.
 * A claim still waiting, or a payment that has not expired, is returned as it is, QR and all, whatever method this call
 * asks for, so a double tap or a second device never makes a second payment. A claim with no answer after
 * `claimTimeoutMs` is marked failed, and a new one is made. A team starts at most `maxAttemptsPerHour` payments in any
 * hour (#675); the answer says when it may start the next. Payment needs an API key on the deployment, the day payment
 * opens, a lock from "Daftar" that has not lapsed, and a price. Staging's `LEAGUE_PAYMENT_TEST` opens it early, at
 * `testAmount` whatever the wave's price, with the service fee on top.
 */
export const pay = mutation({
  args: t.Object({ method: t.Union([t.Literal("qris"), t.Literal("va")]), bank: t.Optional(t.String()) }),
  handler: async (ctx, { method, bank }): Promise<string> => {
    const { user, team } = await myTeam(ctx);
    if (team.captainId !== user.id) fail("FORBIDDEN", "Kapten timmu yang membayar pendaftaran.");
    requireNoMaintenance(ctx, "payment");
    const now = Date.now();
    const test = ctx.config.leaguePaymentTest;
    const config = ctx.config.ngonlenin;
    if (!config || !paymentOpen(now, test)) fail("CLOSED", "Pembayaran pendaftaran belum dibuka.");
    const attempts = await attemptsOf(ctx, team.id);
    if (team.registration?.paid || attempts.some((attempt) => attempt.status === "paid")) fail("PAID", "Timmu sudah lunas.");
    const lock = team.registrationLock;
    if (!lock || now > payByOf(lock)) fail("NOT_REGISTERED", "Daftarkan timmu dulu di langkah Pendaftaran.");
    const live = attempts.find((attempt) => isLive(attempt, now));
    if (live) return live.id;
    const lastHour = attempts.filter((attempt) => attempt.method !== "transfer" && attempt.createdAt > now - 3600_000);
    if (lastHour.length >= maxAttemptsPerHour) {
      fail("RATE_LIMITED", `Timmu sudah membuat ${maxAttemptsPerHour} pembayaran dalam satu jam terakhir. Buat lagi mulai ${wibLabel(lastHour[lastHour.length - 1].createdAt + 3600_000)}.`);
    }
    const price = amountDue(lock, test);
    if (price === null) fail("NO_PRICE", "Harga gelombang timmu belum ditetapkan panitia.");
    if (method === "va" ? !bank || !isVaBank(bank, config.api) : bank !== undefined) fail("VALIDATION", "Pilih bank untuk virtual account.");
    for (const attempt of attempts.filter((row) => row.status === "claimed")) {
      const error = "Tidak ada jawaban dari Ngonlenin; hasilnya tidak diketahui.";
      await ctx.db.update(leaguePayments).set({ status: "failed", error, updatedAt: now }).where(eq(leaguePayments.id, attempt.id));
      await logPayment(ctx, { attempt, kind: "timedOut", actor: "system", source: "captain", statusBefore: "claimed", statusAfter: "failed", reason: error, problem: "failed", key: `fail:${attempt.id}` });
    }
    const { fee, total } = chargeFor(price, method);
    // Keep an immediate retry newer than the failed row even when both share the same millisecond.
    const creationTime = Math.max(now, (attempts[0]?.creationTime ?? 0) + 0.001);
    const [claim] = await ctx.db.insert(leaguePayments).values({
      creationTime,
      teamId: team.id, season: leagueSeason, reference: newPaymentReference(), status: "claimed", method, ...(bank ? { bank } : {}), amount: total, price, fee, wave: lock.wave,
      startedBy: user.id, createdAt: now, updatedAt: now,
    }).returning();
    const paymentId = claim.id;
    await logPayment(ctx, { attempt: claim, kind: "claimed", actor: "captain", actorId: user.id, source: "captain", statusAfter: "claimed", key: `claim:${paymentId}` });
    await ctx.scheduler.runAfter(0, "leaguePayments.create", { paymentId });
    await notifyPayment(ctx, team.id);
    return paymentId;
  },
});
/** What the create call sends for a claim still waiting, or null once it is not: the total, the method, the captain and our reference. */
export const createRequest = query({
  internal: true,
  args: t.Object({ paymentId: t.String() }),
  handler: async (ctx, { paymentId }) => {
    const row = await attemptOf(ctx, paymentId);
    if (row?.status !== "claimed" || (row.method !== "qris" && row.method !== "va")) return null;
    const [participant, account] = await Promise.all([
      ctx.db.select().from(leagueParticipants).where(and(eq(leagueParticipants.ownerId, row.startedBy),
        eq(leagueParticipants.season, row.season))).limit(2).then((rows) => unique(rows, "participant for account and season")),
      ctx.db.select({ name: authUser.name, email: authUser.email }).from(authUser).where(eq(authUser.id, row.startedBy)).then(([user]) => user),
    ]);
    if (!account?.email) return null;
    const url = ctx.config.leagueUrl ? new URL("/daftar", ctx.config.leagueUrl).href : undefined;
    return {
      amount: row.amount, method: row.method, ...(row.bank ? { bank: row.bank } : {}), customerName: participant?.fullName || account.name || "Kapten tim",
      customerEmail: account.email, externalId: row.reference, ...(url ? { returnUrl: url } : {}),
    };
  },
});

/** How many times the merchant API's create is sent again, and how long after, while its claim holds (#755). */
export const createRetries = 3;
export const createRetryMs = 5_000;

/**
 * The team's earlier tries that might still turn out paid (#675): unpaid ones from the last day that Ngonlenin can
 * read, by id or, on the merchant API, by reference. Newest first, at most five.
 */
export const earlier = query({
  internal: true,
  args: t.Object({ paymentId: t.String() }),
  handler: async (ctx, { paymentId }) => {
    const row = await attemptOf(ctx, paymentId);
    if (!row) return [];
    const readable = ctx.config.ngonlenin?.api === "merchant" ? () => true : (attempt: typeof leaguePayments.$inferSelect) => Boolean(attempt.paymentTransactionId);
    return (await attemptsOf(ctx, row.teamId))
      .filter((attempt) => attempt.id !== paymentId && attempt.method !== "transfer" && attempt.status !== "paid" && attempt.status !== "claimed")
      .filter((attempt) => attempt.createdAt > row.createdAt - 86_400_000 && readable(attempt))
      .slice(0, 5)
      .map(({ id, paymentTransactionId, reference, expiresAt }) => ({ id, paymentTransactionId, reference, expiresAt }));
  },
});

// Earlier payment reads can take longer than a claim. Check again just before sending,
// including on merchant retries, in case a webhook or another device won the race.
const canSend = query({
  internal: true,
  args: t.Object({ paymentId: t.String() }),
  handler: async (ctx, { paymentId }) => {
    const row = await attemptOf(ctx, paymentId);
    if (!row || row.status !== "claimed" || !isLive(row, Date.now())) return false;
    return !(await paidAttempt(ctx, row.teamId));
  },
});

const scheduleRetry = mutation({
  internal: true,
  args: t.Object({ paymentId: t.String(), tries: t.Number() }),
  handler: async (ctx, args) => ctx.scheduler.runAfter(createRetryMs, "leaguePayments.create", args),
});


/**
 * Calls Ngonlenin for a claim, then stores the payment or releases the claim with what Ngonlenin said. First, before
 * any new code exists, it reads the team's earlier tries (`earlier`): one that reads paid settles the team, and no new
 * code is made, so an old QR paid at the last moment is not followed by a second payment (#675). On the merchant
 * API, whose create is idempotent by our reference, no answer, a 429 or a 5xx sends the same create again, and so does
 * a payment still `processing` (no QR yet), `createRetries` times `createRetryMs` apart; a claim that has stopped
 * waiting meanwhile ends the retries (`createRequest` is then null).
 */
export const create = action({
  internal: true,
  args: t.Object({ paymentId: t.String(), tries: t.Optional(t.Number()) }),
  handler: async (ctx, { paymentId, tries = 0 }) => {
    const request = await ctx.runQuery(createRequest, { paymentId });
    const config = ctx.config.ngonlenin;
    if (!request || !config) {
      await ctx.runMutation(release, { paymentId, error: config ? "Data kapten tidak lengkap." : "Kunci API Ngonlenin belum dipasang." });
      return;
    }
    if (!tries) {
      for (const row of await ctx.runQuery(earlier, { paymentId })) {
        const final = finalRead(row.expiresAt, Date.now());
        const read = readOf(await readPayment(config, row));
        if (!read || (read === 404 ? !final : paymentState(read.status) !== "paid")) continue;
        if (await ctx.runMutation(settle, { paymentId: row.id, read, final }) !== "paid") continue;
        await ctx.runMutation(release, { paymentId, error: `Tidak dibuat: pembayaran ${row.reference} ternyata sudah lunas.` });
        return;
      }
    }
    if (!await ctx.runQuery(canSend, { paymentId })) {
      await ctx.runMutation(release, { paymentId, error: "Percobaan kedaluwarsa atau tim sudah lunas." });
      return;
    }
    const result = await createPayment(config, request);
    const again = config.api === "merchant" && tries < createRetries && (result.ok ? paymentState(result.data.status) === "processing" : retryable(result));
    if (again) {
      await ctx.runMutation(scheduleRetry, { paymentId, tries: tries + 1 });
      return;
    }
    if (!result.ok) {
      await ctx.runMutation(release, { paymentId, error: failureText(result), by: "ngonlenin" });
      return;
    }
    const { paymentTransactionId, status, requestId, qrCode, vaNumber, paymentUrl, expiresAt } = result.data;
    await ctx.runMutation(store, { paymentId, paymentTransactionId, status, requestId, qrCode, vaNumber, paymentUrl, expiresAt });
  },
});

const optionalText = t.Union([t.String(), t.Null()]);

/**
 * Stores Ngonlenin's payment on its claim, which becomes pending until `expiresAt`: when Ngonlenin leaves it out, as it
 * does for every QRIS code, 5 minutes for QRIS (`qrisLifetimeMs`, #675, #834) and 60 minutes for a virtual account. An answer with no QR string or VA number to show, or that Ngonlenin already calls failed, is failed with
 * Ngonlenin's status and request id as the reason. A claim already marked failed for taking too long keeps that status
 * but gets the transaction id, so a payment on it is still found. Each answer is one event in the payment log (#838).
 */
export const store = mutation({
  internal: true,
  args: t.Object({
    paymentId: t.String(), paymentTransactionId: t.String(), status: t.Optional(t.String()), requestId: t.Optional(optionalText),
    qrCode: optionalText, vaNumber: optionalText, paymentUrl: optionalText, expiresAt: t.Union([t.Number(), t.Null()]),
  }),
  handler: async (ctx, { paymentId, paymentTransactionId, status = "pending", requestId, qrCode, vaNumber, paymentUrl, expiresAt }) => {
    const row = await attemptOf(ctx, paymentId);
    if (!row) return;
    const now = Date.now();
    const shown = row.method === "qris" ? qrCode : vaNumber;
    const details = {
      paymentTransactionId, ...(qrCode ? { qrCode } : {}), ...(vaNumber ? { vaNumber } : {}), ...(paymentUrl ? { paymentUrl } : {}),
      expiresAt: expiresAt ?? now + (row.method === "qris" ? qrisLifetimeMs : defaultExpiryMs), updatedAt: now,
    };
    const why = `status ${status}${requestId ? `, request ${requestId}` : ""}`;
    const error = row.status !== "claimed" ? undefined
      : paymentState(status) === "failed" ? `Ngonlenin gagal membuat pembayaran (${why}).` : !shown ? `Ngonlenin tidak mengirim kode pembayaran (${why}).` : undefined;
    const next = row.status !== "claimed" ? row.status : error ? "failed" : "pending";
    await ctx.db.update(leaguePayments).set({ ...details, ...(row.status === "claimed" ? { status: next } : {}), ...(error ? { error } : {}) }).where(eq(leaguePayments.id, paymentId));
    await notifyPayment(ctx, row.teamId);
    await logPayment(ctx, {
      attempt: { ...row, ...details }, kind: error ? "failed" : "created", actor: "ngonlenin", source: "api", statusBefore: row.status, statusAfter: next,
      requestId: requestId ?? undefined, reason: error ?? (row.status === "claimed" ? undefined : "Jawaban datang setelah percobaan ditandai gagal."),
      ...(error ? { problem: "failed" as const, key: `fail:${paymentId}` } : { key: `create:${paymentId}` }),
    });
  },
});

/** A failed call releases its claim, so the captain can try again at once. `by` says Ngonlenin refused, not our side. */
export const release = mutation({
  internal: true,
  args: t.Object({ paymentId: t.String(), error: t.String(), by: t.Optional(t.Literal("ngonlenin")) }),
  handler: async (ctx, { paymentId, error, by }) => {
    const row = await attemptOf(ctx, paymentId);
    if (row?.status !== "claimed") return;
    const reason = error.slice(0, 500);
    await ctx.db.update(leaguePayments).set({ status: "failed", error: reason, updatedAt: Date.now() }).where(eq(leaguePayments.id, paymentId));
    await notifyPayment(ctx, row.teamId);
    await logPayment(ctx, { attempt: row, kind: "failed", actor: by ?? "system", source: "api", statusBefore: "claimed", statusAfter: "failed", reason, problem: "failed", key: `fail:${paymentId}` });
  },
});

/** The virtual account banks the deployment's Ngonlenin API takes, for the captain's choice (#755). */
export const banks = query({
  args: t.Object({}),
  handler: async (ctx) => vaBanksFor(ctx.config.ngonlenin?.api ?? "v1"),
});

/** An attempt as the captain's payment step shows it, `amount` being the total to pay. Ngonlenin's error text stays with staff. */
export function attemptView(row: typeof leaguePayments.$inferSelect) {
  const { price, fee } = chargeOf({ amount: row.amount, price: row.price ?? undefined, fee: row.fee ?? undefined });
  return {
    id: row.id, status: row.status, method: row.method, bank: row.bank ?? null, amount: row.amount, price, fee, reference: row.reference,
    qrCode: row.qrCode ?? null, vaNumber: row.vaNumber ?? null, expiresAt: row.expiresAt ?? null, createdAt: row.createdAt, paidAt: row.paidAt ?? null,
  };
}

/**
 * The caller's team's latest payment attempt, for its captain only: teammates see that the captain pays, and every
 * member sees the paid state from `league.mine`. Null for anyone else, or before the first attempt.
 */
export const current = query({
  args: t.Object({}),
  handler: async (ctx) => {
    const access = await participantAccess(ctx);
    if (!access?.participant || !access.active) return null;
    const row = await membershipOf(ctx, access.user.id);
    const team = row && (await ctx.db.select().from(leagueTeams).where(eq(leagueTeams.id, row.teamId)))[0];
    if (!team || team.captainId !== access.user.id) return null;
    const latest = (await attemptsOf(ctx, team.id)).find((attempt) => attempt.method !== "transfer");
    return latest ? attemptView(latest) : null;
  },
});

// Only the merchant API supports safe creation retries. The action schedules these itself.
export const createPaymentJob: JobHandler = (ctx, { paymentId, tries }) => {
  if (typeof paymentId !== "string") throw new Error("Missing payment id");
  return runAction(ctx, null, create, { paymentId, ...(typeof tries === "number" ? { tries } : {}) });
};
