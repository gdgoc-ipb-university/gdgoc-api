import { and, desc, eq, gt, gte } from "drizzle-orm";
import { t } from "elysia";
import { accessLog, leaguePaymentLog, leaguePaymentEvents, leaguePayments, leagueTeams, leagueWithdrawals } from "../../db/schema";
import { mutation, action, type MutationCtx } from "../../functions";
import { literals } from "../../literals";
import { chargeOf } from "../../../packages/shared/src/lib/league-payment";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { payByOf, techLeagueFees, waveOf } from "../../../packages/shared/src/lib/tech-league";
import { startOfDay } from "../../../packages/shared/src/lib/schedule";
import { membershipOf } from "./teams";
import { summarizeTeam } from "./payment-summary";

type Event = typeof leaguePaymentLog.$inferInsert;
/** One event: what happened and the facts the change knows. `attempt` gives the attempt's own facts. */
export type LogEntry = Partial<Event> & Pick<Event, "kind" | "actor" | "source"> & { attempt?: typeof leaguePayments.$inferSelect };

/** A VA number as the log keeps it: its first four digits, the bank's prefix, and its last four. */
export function maskVa(number: string) {
  const digits = number.replace(/\s/g, "");
  return digits.length > 8 ? `${digits.slice(0, 4)}${"•".repeat(digits.length - 8)}${digits.slice(-4)}` : `••••${digits.slice(-4)}`;
}

/** What an event copies from its attempt: the team, the amounts, how it is paid, our reference and Ngonlenin's id. Never the QR string. */
function factsOf(row: typeof leaguePayments.$inferSelect) {
  const { price, fee } = chargeOf({ amount: row.amount, price: row.price ?? undefined, fee: row.fee ?? undefined });
  return {
    season: row.season, teamId: row.teamId, paymentId: row.id, amount: row.amount, price, fee, method: row.method, bank: row.bank, wave: row.wave,
    reference: row.reference, transactionId: row.paymentTransactionId, expiresAt: row.expiresAt, vaNumber: row.vaNumber && maskVa(row.vaNumber),
  };
}

const defined = <T extends object>(value: T) => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as Partial<T>;

/**
 * Writes one event of the payment log and, unless `summarize` is false, refreshes its team's row. Callers log a change
 * after its checks pass, in its transaction, with the status before and after when it moves one.
 */
export async function logPayment(ctx: MutationCtx, { attempt, ...entry }: LogEntry, { summarize = true } = {}) {
  const event = { season: leagueSeason, at: Date.now(), rebuilt: false, ...(attempt ? defined(factsOf(attempt)) : {}), ...defined(entry) } as Event;
  // Several changes can share a millisecond, including a replay immediately after settlement.
  // Keep their actual write order inside the same serializable transaction as the summary.
  if (event.teamId && !event.rebuilt) {
    const [previous] = await ctx.db.select({ time: leaguePaymentLog.creationTime }).from(leaguePaymentLog)
      .where(and(eq(leaguePaymentLog.teamId, event.teamId), eq(leaguePaymentLog.at, event.at)))
      .orderBy(desc(leaguePaymentLog.creationTime)).limit(1);
    if (previous) event.creationTime = Math.max(Date.now(), previous.time + 0.001);
  }
  await ctx.db.insert(leaguePaymentLog).values(event);
  if (event.teamId && summarize) await summarizeTeam(ctx, event.teamId);
}

const steps = ["payments", "webhooks", "extensions", "teams"] as const;
const stepArg = literals(steps);
/** Rows per call of `rebuild`; a team's step also reads its events again. */
const batch = { payments: 100, webhooks: 200, extensions: 200, teams: 25 } as const;

/** Errors as `leaguePayments.ts` and `ngonlenin.ts` write them, for telling a rebuilt failure's kind and source. */
const errors = {
  timeout: /^Tidak ada jawaban dari Ngonlenin/, create: /^Ngonlenin (gagal membuat|tidak mengirim kode)/, mismatch: /^Ngonlenin mencatat lunas/,
  read: /^Ngonlenin: /, ours: /^(Kunci API Ngonlenin|Data kapten|Tidak dibuat:)/, twice: /^Pembayaran kedua/,
};

/** Inserts a rebuilt event unless one with its key, rebuilt or live, is there already. */
async function rebuilt(ctx: MutationCtx, entry: LogEntry & { key: string }) {
  if ((await ctx.db.select({ id: leaguePaymentLog.id }).from(leaguePaymentLog).where(eq(leaguePaymentLog.key, entry.key)).limit(1)).length) return 0;
  await logPayment(ctx, { ...entry, rebuilt: true }, { summarize: false });
  return 1;
}

/**
 * An attempt's events from its stored row: the claim (or staff's "Tandai lunas"), Ngonlenin's answer when it has an id
 * and no failure to create, and the status it ended in. The answer's own time is not stored, so it takes the claim's.
 */
async function rebuildPayment(ctx: MutationCtx, row: typeof leaguePayments.$inferSelect) {
  if (row.method === "transfer") {
    return rebuilt(ctx, { attempt: row, kind: "markedPaid", at: row.paidAt ?? row.createdAt, actor: "staff", actorId: row.confirmedBy ?? row.startedBy, source: "staff", statusAfter: "paid", reason: row.reason, key: `paid:${row.id}` });
  }
  const error = row.error ?? "";
  let written = await rebuilt(ctx, { attempt: row, kind: "claimed", at: row.createdAt, actor: "captain", actorId: row.startedBy, source: "captain", statusAfter: "claimed", key: `claim:${row.id}` });
  const failedToCreate = row.status === "failed" && (errors.timeout.test(error) || errors.create.test(error) || errors.ours.test(error) || !row.paymentTransactionId);
  if (row.paymentTransactionId && !failedToCreate) {
    written += await rebuilt(ctx, { attempt: row, kind: "created", at: row.createdAt, actor: "ngonlenin", source: "api", statusBefore: "claimed", statusAfter: "pending", key: `create:${row.id}` });
  }
  const end = row.checkedAt ?? row.updatedAt;
  if (row.status === "paid") {
    const twice = errors.twice.test(row.reason ?? "");
    written += await rebuilt(ctx, {
      attempt: row, kind: "paid", at: end, actor: "ngonlenin", source: row.confirmedVia ?? "backfill", statusAfter: "paid", reason: row.reason, ...(twice ? { problem: "twice" as const } : {}), key: `paid:${row.id}`,
    });
  } else if (row.status === "expired") {
    written += await rebuilt(ctx, { attempt: row, kind: "expired", at: row.checkedAt ?? row.expiresAt ?? row.updatedAt, actor: "system", source: "poll", statusBefore: "pending", statusAfter: "expired", key: `expired:${row.id}` });
  } else if (row.status === "failed") {
    const timedOut = errors.timeout.test(error);
    const fromCreate = failedToCreate && !timedOut;
    written += await rebuilt(ctx, {
      attempt: row, kind: timedOut ? "timedOut" : "failed", at: row.updatedAt, actor: timedOut || errors.ours.test(error) ? "system" : "ngonlenin",
      source: timedOut ? "captain" : fromCreate ? "api" : "backfill", ...(failedToCreate ? { statusBefore: "claimed" as const } : {}), statusAfter: "failed",
      reason: error || undefined, problem: errors.mismatch.test(error) ? "mismatch" : "failed", key: `fail:${row.id}`,
    });
  }
  return written;
}

/** A stored webhook, with its outcome and the amount Ngonlenin's read said. A sale in the merchant's own store is not the league's. */
async function rebuildWebhook(ctx: MutationCtx, event: typeof leaguePaymentEvents.$inferSelect) {
  if (event.outcome === "ignored") return 0;
  const attempt = event.paymentId ? (await ctx.db.select().from(leaguePayments).where(eq(leaguePayments.id, event.paymentId)))[0] : null;
  return rebuilt(ctx, {
    ...(attempt ? { attempt } : {}), kind: "webhook", at: event.receivedAt, actor: "ngonlenin", source: "webhook", transactionId: event.paymentTransactionId,
    webhookOutcome: event.outcome, amountRead: event.readAmount ?? event.amount, readStatus: event.readStatus,
    ...(event.outcome === "mismatch" || event.outcome === "unmatched" ? { problem: event.outcome } : {}), key: `webhook:${event.id}`,
  });
}

/**
 * A "Perpanjang batas bayar" from the access log: the team by its name then, or else by its captain's team now; the old
 * and new deadline from `detail`.
 */
async function rebuildExtension(ctx: MutationCtx, row: typeof accessLog.$inferSelect, teams: typeof leagueTeams.$inferSelect[]) {
  const [from, to] = (row.detail ?? "").split(",").map(Number);
  const member = row.targetId ? await membershipOf(ctx, row.targetId) : null;
  const team = teams.find((item) => item.name === row.from) ?? (member ? teams.find((item) => item.id === member.teamId) : undefined);
  if (!team || !Number.isFinite(from) || !Number.isFinite(to)) return 0;
  return rebuilt(ctx, {
    teamId: team.id, season: team.season, kind: "payByExtended", at: row.at, actor: "staff", actorId: row.actorId, source: "staff", wave: team.registrationLock?.wave,
    payByBefore: from, payBy: to, reason: row.to, key: `access:${row.id}`,
  });
}

/**
 * A team's lock from "Daftar", with the deadline it set: the one the first extension moved, if staff extended it. A
 * confirmed team withdrawal. Then the team's row, from all its events.
 */
async function rebuildTeam(ctx: MutationCtx, team: typeof leagueTeams.$inferSelect) {
  let written = 0;
  const lock = team.registrationLock;
  if (lock) {
    const [extended] = await ctx.db.select().from(leaguePaymentLog).where(and(eq(leaguePaymentLog.teamId, team.id),
      eq(leaguePaymentLog.kind, "payByExtended"))).orderBy(leaguePaymentLog.at).limit(1);
    written += await rebuilt(ctx, {
      teamId: team.id, season: team.season, kind: "locked", at: lock.lockedAt, actor: "captain", actorId: lock.lockedBy, source: "captain", wave: lock.wave,
      price: lock.price ?? waveOf(lock.wave)?.price ?? undefined, payBy: extended?.payByBefore ?? payByOf(lock), key: `lock:${team.id}:${lock.lockedAt}`,
    });
  }
  if (team.withdrawnAt) {
    const requests = await ctx.db.select().from(leagueWithdrawals).where(eq(leagueWithdrawals.teamId, team.id));
    for (const request of requests.filter((item) => item.kind === "team" && item.state === "confirmed")) {
      written += await rebuilt(ctx, { teamId: team.id, season: team.season, kind: "withdrawn", at: request.decidedAt ?? team.withdrawnAt, actor: "staff", actorId: request.decidedBy, source: "staff", key: `withdrawal:${request.id}` });
    }
  }
  await summarizeTeam(ctx, team.id);
  return written;
}

/** One batch of one step of `backfill`: the rows after `cursor`, how many events it wrote, and where the next batch starts. */
export const rebuild = mutation({
  internal: true,
  args: t.Object({ step: stepArg, cursor: t.Union([t.String(), t.Null()]) }),
  handler: async (ctx, { step, cursor }) => {

    const limit = batch[step];
    // Rebuilding adds rows only to the log and its summary. Read the source tables by immutable id.
    async function visit<T extends { id: string }>(rows: T[], rebuildRow: (row: T) => Promise<number>) {
      let written = 0;
      for (const row of rows) written += await rebuildRow(row);
      return { written, cursor: rows.at(-1)?.id ?? "", done: rows.length < limit };
    }
    if (step === "payments") {
      const rows = await ctx.db.select().from(leaguePayments).where(cursor ? gt(leaguePayments.id, cursor) : undefined)
        .orderBy(leaguePayments.id).limit(limit);
      return visit(rows, (row) => rebuildPayment(ctx, row));
    }
    if (step === "webhooks") {
      const rows = await ctx.db.select().from(leaguePaymentEvents).where(cursor ? gt(leaguePaymentEvents.id, cursor) : undefined)
        .orderBy(leaguePaymentEvents.id).limit(limit);
      return visit(rows, (row) => rebuildWebhook(ctx, row));
    }
    if (step === "extensions") {
      const rows = await ctx.db.select().from(accessLog).where(and(eq(accessLog.change, "leaguePayBy"),
        gte(accessLog.at, startOfDay(techLeagueFees.payment.opensAt)), cursor ? gt(accessLog.id, cursor) : undefined))
        .orderBy(accessLog.id).limit(limit);
      const teams = rows.length ? await ctx.db.select().from(leagueTeams).where(eq(leagueTeams.season, leagueSeason)) : [];
      return visit(rows, (row) => rebuildExtension(ctx, row, teams));
    }
    const teams = await ctx.db.select().from(leagueTeams).where(cursor ? gt(leagueTeams.id, cursor) : undefined)
      .orderBy(leagueTeams.id).limit(limit);
    return visit(teams, (row) => rebuildTeam(ctx, row));
  },
});

/** Rebuild payment history using only the stored records. Live keys survive a rerun. */
export const backfill = action({
  internal: true,
  args: t.Object({}),
  handler: async (ctx) => {
    const written: Record<string, number> = {};
    for (const name of steps) {
      written[name] = 0;
      for (let cursor: string | null = null, done = false; !done;) {
        const result: { written: number; cursor: string; done: boolean } = await ctx.runMutation(rebuild, { step: name, cursor });
        written[name] += result.written;
        ({ cursor, done } = result);
      }
    }
    return written;
  },
});
