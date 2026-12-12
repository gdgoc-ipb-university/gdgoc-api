import { eq, sql } from "drizzle-orm";
import type { PaymentStatus } from "../../../packages/shared/src/lib/league-payment";
import { leaguePaymentLog, leaguePaymentLogTeams } from "../../db/schema/league";
import { unique } from "../../db/unique";
import type { MutationCtx } from "../../functions";

// An imported attempt may have just one timestamp for several steps. A random id cannot order its states.
export const stepOrder = sql`case ${leaguePaymentLog.kind}
  when 'locked' then 0 when 'claimed' then 1 when 'created' then 2 else 3 end`;

export async function summarizeTeam({ db }: MutationCtx, teamId: string) {
  const events = await db.select().from(leaguePaymentLog).where(eq(leaguePaymentLog.teamId, teamId))
    .orderBy(leaguePaymentLog.at, leaguePaymentLog.creationTime, stepOrder, leaguePaymentLog.id);
  const row = unique(await db.select({ id: leaguePaymentLogTeams.id }).from(leaguePaymentLogTeams)
    .where(eq(leaguePaymentLogTeams.teamId, teamId)).limit(2), "payment summary per team");
  if (!events.length) {
    if (row) await db.delete(leaguePaymentLogTeams).where(eq(leaguePaymentLogTeams.id, row.id));
    return;
  }
  const summary = summaryOf(teamId, events);
  if (row) await db.update(leaguePaymentLogTeams).set(summary).where(eq(leaguePaymentLogTeams.id, row.id));
  else await db.insert(leaguePaymentLogTeams).values(summary);
}

/**
 * A team's row from its events, oldest first: each attempt's latest status and total, the team paid once an attempt
 * is (its earliest paid one counting), else at its latest attempt's status.
 */
export function summaryOf(teamId: string, events: (typeof leaguePaymentLog.$inferSelect)[]): typeof leaguePaymentLogTeams.$inferInsert {
  const kinds: Record<string, number> = {};
  const attempts = new Map<string, { at: number; status?: PaymentStatus; amount?: number; paidAt?: number }>();
  let failures = 0, mismatches = 0;
  for (const event of events) {
    kinds[event.kind] = (kinds[event.kind] ?? 0) + 1;
    if (event.problem === "failed") failures++;
    if (event.problem === "mismatch") mismatches++;
    if (!event.paymentId) continue;
    const attempt = attempts.get(event.paymentId) ?? { at: event.at };
    if (event.statusAfter) attempt.status = event.statusAfter;
    if (event.statusAfter === "paid") attempt.paidAt ??= event.at;
    attempt.amount = event.amount ?? attempt.amount;
    attempts.set(event.paymentId, attempt);
  }
  const all = [...attempts.values()];
  const paid = all.filter((attempt) => attempt.status === "paid").sort((a, b) => a.paidAt! - b.paidAt!);
  const latest = all.reduce<(typeof all)[number] | undefined>((last, attempt) => !last || attempt.at >= last.at ? attempt : last, undefined);
  const amount = paid[0]?.amount ?? latest?.amount;
  const last = events[events.length - 1];
  return {
    teamId, season: events[0].season, events: events.length, kinds, attempts: all.length, paid: paid.length, paidAt: paid[0]?.paidAt ?? null,
    status: paid.length ? "paid" : latest?.status ?? "none", amount: amount ?? null,
    failures, mismatches, firstAt: events[0].at, lastAt: last.at, lastKind: last.kind,
  };
}
