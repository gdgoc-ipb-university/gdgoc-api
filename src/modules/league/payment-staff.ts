import { desc, eq, inArray } from "drizzle-orm";
import { t } from "elysia";
import { leaguePayments, leagueTeams, leaguePaymentEvents } from "../../db/schema";
import { query, mutation, type QueryCtx, type MutationCtx } from "../../functions";
import { literals } from "../../literals";
import { requirePermission } from "../access/permissions";
import { logAccess } from "../access/access-log";
import { logPayment } from "./payment-log";
import { notifyPayment } from "./ngonlenin";
import { attemptsOf } from "./charge";
import { profileName } from "./file-context";
import { fail } from "./writer";
import { chargeOf, isLive, newPaymentReference, payByExtension } from "../../../packages/shared/src/lib/league-payment";
import { payByOf } from "../../../packages/shared/src/lib/tech-league";
import { jakartaStamp, leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { inPaymentFilter, paymentFilters, type PaymentFilter } from "../../../packages/shared/src/lib/league-staff";
import { matchesSearch } from "../../../packages/shared/src/lib/list-params";
import { pageSlice } from "../../../packages/shared/src/lib/member-table";

/** The largest amount staff can record for one team, well above any wave's price. */
const maxAmount = 10_000_000;

/** An attempt as staff see it on the Pembayaran tab and in its CSV: its team (null once deleted), its registration fee, service fee and total (`amount`), how a paid one was confirmed and why one failed. */
function staffAttempt(row: typeof leaguePayments.$inferSelect, team: { id: string; name: string; code: string } | null, confirmedBy: string | null) {
  const { price, fee } = chargeOf({ amount: row.amount, price: row.price ?? undefined, fee: row.fee ?? undefined });
  return {
    id: row.id, team, wave: row.wave, amount: row.amount, price, fee, method: row.method, bank: row.bank ?? null, status: row.status,
    reference: row.reference, paymentTransactionId: row.paymentTransactionId ?? null, createdAt: row.createdAt, expiresAt: row.expiresAt ?? null,
    paidAt: row.paidAt ?? null, confirmedVia: row.confirmedVia ?? null, confirmedBy, reason: row.reason ?? null, error: row.error ?? null,
  };
}

/** The season's attempts, newest first, and its teams by id, in two index ranges. */
async function seasonPayments(ctx: QueryCtx) {
  const [rows, teams] = await Promise.all([
    ctx.db.select().from(leaguePayments).where(eq(leaguePayments.season, leagueSeason))
      .orderBy(desc(leaguePayments.createdAt), desc(leaguePayments.creationTime), desc(leaguePayments.id)),
    ctx.db.select().from(leagueTeams).where(eq(leagueTeams.season, leagueSeason)),
  ]);
  const byId = new Map(teams.map((team) => [team.id, { id: team.id, name: team.name, code: team.code }]));
  return { rows, teamOf: (id: string) => byId.get(id) ?? null };
}

/**
 * For holders of `league.view` (#461): one page of the season's payment attempts, newest first (#787), in `status`
 * ("waiting" holds those made and those waiting to be paid) and whose team name or code, reference or Ngonlenin id
 * holds `search`; `counts` gives each status after the search. Beside the page, for the whole season: `summary` (the
 * attempts, the paid ones and their registration fees), the teams that paid more than once (`twice`), and the paid
 * payments Ngonlenin reported that match no attempt, or not its total (`unmatched`).
 *
 * The attempts and the season's teams are two index ranges and the payments to check two more; who confirmed an attempt
 * is read only for the page's rows.
 */
export const staffPayments = query({
  args: t.Object({ search: t.String(), status: literals(paymentFilters), page: t.Number(), pageSize: t.Number() }),
  handler: async (ctx, { search, status, page, pageSize }) => {
    await requirePermission(ctx, "league.view");
    const term = search.slice(0, 80);
    const [{ rows, teamOf }, events] = await Promise.all([
      seasonPayments(ctx),
      ctx.db.select({ event: leaguePaymentEvents, teamId: leaguePayments.teamId, expected: leaguePayments.amount })
        .from(leaguePaymentEvents).leftJoin(leaguePayments, eq(leaguePayments.id, leaguePaymentEvents.paymentId))
        .where(inArray(leaguePaymentEvents.outcome, ["unmatched", "mismatch"]))
        .orderBy(desc(leaguePaymentEvents.receivedAt), desc(leaguePaymentEvents.creationTime), desc(leaguePaymentEvents.id)),
    ]);
    const paid = rows.filter((row) => row.status === "paid");
    const paidTimes = new Map<string, number>();
    for (const row of paid) paidTimes.set(row.teamId, (paidTimes.get(row.teamId) ?? 0) + 1);
    const found = rows.filter((row) => matchesSearch(term, teamOf(row.teamId)?.name, teamOf(row.teamId)?.code, row.reference, row.paymentTransactionId ?? undefined));
    const matching = found.filter((row) => inPaymentFilter(row.status, status));
    const slice = pageSlice(matching.length, page, pageSize);
    return {
      rows: await Promise.all(matching.slice(slice.start, slice.end).map(async (row) => ({
        ...staffAttempt(row, teamOf(row.teamId), row.confirmedBy ? await profileName(ctx, row.confirmedBy) : null),
        // A team paid twice, an expired QR paid after "Tandai lunas" say, waits for a refund by hand.
        paidTwice: row.status === "paid" && (paidTimes.get(row.teamId) ?? 0) > 1,
      }))),
      counts: Object.fromEntries(paymentFilters.map((key) => [key, found.filter((row) => inPaymentFilter(row.status, key)).length])) as Record<PaymentFilter, number>,
      total: matching.length, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount,
      summary: { attempts: rows.length, paid: paid.length, price: paid.reduce((sum, row) => sum + chargeOf({ amount: row.amount, price: row.price ?? undefined, fee: row.fee ?? undefined }).price, 0) },
      twice: [...paidTimes].filter(([, times]) => times > 1).flatMap(([teamId]) => teamOf(teamId) ?? []),
      unmatched: events.map(({ event, teamId, expected }) => ({
        id: event.id, paymentTransactionId: event.paymentTransactionId, receivedAt: event.receivedAt, outcome: event.outcome,
        amount: event.readAmount ?? event.amount ?? null, status: event.readStatus, team: teamId ? teamOf(teamId) : null, expected,
      })),
    };
  },
});

/** Every attempt of the season, newest first, for "Unduh CSV pembayaran" (#787): read when pressed, after `exportPayments` logs it. */
export const exportAttempts = query({
  args: t.Object({}),
  handler: async (ctx) => {
    await requirePermission(ctx, "league.view");
    const { rows, teamOf } = await seasonPayments(ctx);
    // Only attempts staff marked paid name who did; one read per person.
    const names = new Map<string, Promise<string>>();
    const nameOf = (ownerId: string) => { if (!names.has(ownerId)) names.set(ownerId, profileName(ctx, ownerId)); return names.get(ownerId)!; };
    return Promise.all(rows.map(async (row) => staffAttempt(row, teamOf(row.teamId), row.confirmedBy ? await nameOf(row.confirmedBy) : null)));
  },
});

/**
 * "Tandai lunas": staff record a team's registration paid by a backup bank transfer, with the amount received and why,
 * as an attempt staff confirmed. A transfer has no gateway, so no service fee: the amount is all registration fee. It needs "Daftar"'s lock for the wave. The owners' log keeps who did it. A team already
 * paid is refused, and so is one whose captain still holds a live QR or VA, which they could pay within the hour.
 */
export const markPaid = mutation({
  args: t.Object({ teamId: t.String(), amount: t.Number(), reason: t.String() }),
  handler: async (ctx, { teamId, amount, reason }) => {
    const { user } = await requirePermission(ctx, "league.manage");
    const [team] = await ctx.db.select().from(leagueTeams).where(eq(leagueTeams.id, teamId));
    if (!team || team.season !== leagueSeason) fail("NOT_FOUND", "Tim tidak ditemukan.");
    const why = reason.trim();
    if (!why) fail("VALIDATION", "Tulis alasannya, misalnya bukti transfer yang diterima.");
    if (why.length > 500) fail("VALIDATION", "Alasan maksimal 500 karakter.");
    if (!Number.isInteger(amount) || amount < 1 || amount > maxAmount) fail("VALIDATION", "Isi jumlah yang diterima dalam rupiah.");
    const lock = team.registrationLock;
    if (!lock) fail("NOT_REGISTERED", "Tim ini belum menekan Daftar, jadi belum punya gelombang.");
    const attempts = await attemptsOf(ctx, teamId);
    if (team.registration?.paid || attempts.some((attempt) => attempt.status === "paid")) fail("PAID", "Tim ini sudah lunas.");
    const now = Date.now();
    const live = attempts.find((attempt) => isLive(attempt, now));
    if (live) fail("PAYING", `Kapten tim ini masih memegang kode bayar Ngonlenin${live.expiresAt ? ` yang berlaku sampai ${jakartaStamp(live.expiresAt)}` : " yang sedang dibuat"}. Tunggu sampai kodenya dibayar atau kedaluwarsa, supaya tim tidak membayar dua kali.`);
    const [attempt] = await ctx.db.insert(leaguePayments).values({
      teamId, season: team.season, reference: newPaymentReference(), status: "paid", method: "transfer", amount, price: amount, fee: 0, wave: lock.wave,
      startedBy: user.id, createdAt: now, updatedAt: now, paidAt: now, confirmedVia: "staff", confirmedBy: user.id, reason: why,
    }).returning();
    const paymentId = attempt.id;
    await notifyPayment(ctx, teamId);
    await logAccess(ctx, { actorId: user.id, targetId: team.captainId ?? "", change: "leaguePaid", from: team.name, to: why });
    await logPayment(ctx, { attempt, kind: "markedPaid", actor: "staff", actorId: user.id, source: "staff", statusAfter: "paid", reason: why, key: `paid:${paymentId}` });
    return paymentId;
  },
});

const day = 86_400_000;

/**
 * Why "Perpanjang batas bayar" (#835) cannot extend a team's deadline, or null when it can: the team must have pressed
 * "Daftar" and be neither paid nor withdrawn. A lapsed deadline can be extended; that makes the team payable again.
 */
function payByRefusal(team: typeof leagueTeams.$inferSelect, paid: boolean): [string, string] | null {
  if (!team.registrationLock) return ["NOT_REGISTERED", "Tim ini belum menekan Daftar, jadi belum punya batas bayar."];
  if (paid) return ["PAID", "Tim ini sudah lunas."];
  if (team.withdrawnAt) return ["WITHDRAWN", "Tim ini sudah mengundurkan diri."];
  return null;
}

/** The days and reason of an extension, checked; the reason trimmed. */
function extensionOf(days: number, reason: string) {
  if (!Number.isInteger(days) || days < 1 || days > payByExtension.maxDays) fail("VALIDATION", `Perpanjang 1 sampai ${payByExtension.maxDays} hari.`);
  const why = reason.trim();
  if (!why) fail("VALIDATION", "Tulis alasannya, misalnya permintaan tim atau kendala pembayaran.");
  if (why.length > 500) fail("VALIDATION", "Alasan maksimal 500 karakter.");
  return why;
}

/** Whether a team has paid: imported as paid, or an attempt paid. */
async function hasPaid(ctx: QueryCtx | MutationCtx, team: typeof leagueTeams.$inferSelect) {
  return Boolean(team.registration?.paid) || (await attemptsOf(ctx, team.id)).some((attempt) => attempt.status === "paid");
}

/**
 * Moves a team's deadline `days` later than it stands, open or lapsed, keeping the wave and price "Daftar" locked, and
 * logs the team, the old and new deadline and why. Returns the new deadline.
 */
async function extendPayByOf(ctx: MutationCtx, actorId: string, team: typeof leagueTeams.$inferSelect, days: number, why: string) {
  const lock = team.registrationLock!;
  const from = payByOf(lock);
  const payBy = from + days * day;
  await ctx.db.update(leagueTeams).set({ registrationLock: { ...lock, payBy }, updatedAt: Date.now() }).where(eq(leagueTeams.id, team.id));
  await notifyPayment(ctx, team.id);
  const accessId = await logAccess(ctx, { actorId, targetId: team.captainId ?? "", change: "leaguePayBy", from: team.name, to: why, detail: `${from},${payBy}` });
  await logPayment(ctx, { teamId: team.id, season: team.season, kind: "payByExtended", actor: "staff", actorId, source: "staff", wave: lock.wave, payByBefore: from, payBy, reason: why, key: `access:${accessId}` });
  return payBy;
}

/**
 * "Perpanjang batas bayar" (#835): staff give one registered, unpaid team that has not withdrawn `days` more whole days
 * to pay, from its deadline as it stands, with why. A lapsed deadline becomes payable again, so "Daftar" keeps the
 * wave and price it locked. Returns the new deadline.
 */
export const extendPayBy = mutation({
  args: t.Object({ teamId: t.String(), days: t.Number(), reason: t.String() }),
  handler: async (ctx, { teamId, days, reason }) => {
    const { user } = await requirePermission(ctx, "league.manage");
    const [team] = await ctx.db.select().from(leagueTeams).where(eq(leagueTeams.id, teamId));
    if (!team || team.season !== leagueSeason) fail("NOT_FOUND", "Tim tidak ditemukan.");
    const why = extensionOf(days, reason);
    const refused = payByRefusal(team, await hasPaid(ctx, team));
    if (refused) fail(...refused);
    return extendPayByOf(ctx, user.id, team, days, why);
  },
});

/** The teams "Perpanjang semua" would extend (#835), with each deadline as it stands, soonest first. */
export const payByExtendable = query({
  args: t.Object({}),
  handler: async (ctx) => {
    await requirePermission(ctx, "league.manage");
    const [teams, payments] = await Promise.all([
      ctx.db.select().from(leagueTeams).where(eq(leagueTeams.season, leagueSeason)),
      ctx.db.select().from(leaguePayments).where(eq(leaguePayments.season, leagueSeason)),
    ]);
    const paid = new Set(payments.filter((row) => row.status === "paid").map((row) => row.teamId));
    return teams.filter((team) => !payByRefusal(team, Boolean(team.registration?.paid) || paid.has(team.id)))
      .map((team) => ({ id: team.id, name: team.name, payBy: payByOf(team.registrationLock!) }))
      .sort((a, b) => a.payBy - b.payBy);
  },
});

/**
 * "Perpanjang semua" (#835): `extendPayBy` for the teams staff confirmed, at most `payByExtension.batch` a call. A team
 * that no longer qualifies (paid or withdrawn since) is skipped. Returns how many were extended and skipped.
 */
export const extendPayByAll = mutation({
  args: t.Object({ teamIds: t.Array(t.String()), days: t.Number(), reason: t.String() }),
  handler: async (ctx, { teamIds, days, reason }) => {
    const { user } = await requirePermission(ctx, "league.manage");
    if (teamIds.length > payByExtension.batch) fail("VALIDATION", `Paling banyak ${payByExtension.batch} tim sekali simpan.`);
    const why = extensionOf(days, reason);
    let extended = 0;
    for (const teamId of new Set(teamIds)) {
      const [team] = await ctx.db.select().from(leagueTeams).where(eq(leagueTeams.id, teamId));
      if (!team || team.season !== leagueSeason || payByRefusal(team, await hasPaid(ctx, team))) continue;
      await extendPayByOf(ctx, user.id, team, days, why);
      extended++;
    }
    return { extended, skipped: teamIds.length - extended };
  },
});

/** Logs a download of the payments CSV for owners and returns its row count; the dashboard builds the file from `staffPayments`. */
export const exportPayments = mutation({
  args: t.Object({}),
  handler: async (ctx) => {
    const { user } = await requirePermission(ctx, "league.manage");
    const rows = await ctx.db.select({ id: leaguePayments.id }).from(leaguePayments).where(eq(leaguePayments.season, leagueSeason));
    await logAccess(ctx, { actorId: user.id, targetId: "", change: "leaguePaymentsExport", from: "", to: String(rows.length) });
    return rows.length;
  },
});
