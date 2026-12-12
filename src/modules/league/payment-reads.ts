import { unique } from "../../db/unique";
import { and, desc, eq, gte, inArray, isNull, lt, or } from "drizzle-orm";
import { t } from "elysia";
import { emailsOf } from "../../auth/accounts";
import { leaguePaymentLog as log, leaguePaymentLogTeams as summariesTable, leaguePayments, leagueTeams, leagueParticipants, memberProfiles } from "../../db/schema";
import { query, type QueryCtx } from "../../functions";
import { requirePermission } from "../access/permissions";
import { stepOrder } from "./payment-summary";
import { amountDue } from "../../../packages/shared/src/lib/league-payment";
import { dayRange, filtersEvents, logFiltersFrom, logStatuses, paidBy, type LogFilters, type LogProblem, type LogStatus } from "../../../packages/shared/src/lib/league-payment-log";
import { leagueSeason, trackName } from "../../../packages/shared/src/lib/league-team";
import { pageSlice } from "../../../packages/shared/src/lib/member-table";

const newest = [desc(log.at), desc(log.creationTime), desc(stepOrder), desc(log.id)];
/** The most events one load reads to filter by what happened, how or when; past it the answer says it stopped. */
export const scanCap = 2000;
/** Up to this many teams, a filtered load reads each team's events instead of the season's. */
const fewTeams = 25;
const filterArgs = {
  search: t.String(), kind: t.String(), status: t.String(), method: t.String(), wave: t.String(), track: t.String(), from: t.String(), to: t.String(), problems: t.String(),
};
const pageArgs = { page: t.Number(), pageSize: t.Number() };
type Fact = Awaited<ReturnType<typeof readSeason>>["facts"][number];

/**
 * The season's teams with payment activity: each one's row, its team (null once deleted), its status now and what makes
 * it a problem: a mismatch, a second payment, or, while unpaid and not withdrawn, a latest attempt that failed or expired.
 * Also the events with no team, webhooks no attempt knows. Two index ranges and one small one, whatever the log's size.
 */
async function readSeason(ctx: QueryCtx) {
  const [summaries, teams, teamless] = await Promise.all([
    ctx.db.select().from(summariesTable).where(eq(summariesTable.season, leagueSeason))
      .orderBy(desc(summariesTable.lastAt), desc(summariesTable.creationTime), desc(summariesTable.id)),
    ctx.db.select().from(leagueTeams).where(eq(leagueTeams.season, leagueSeason)),
    ctx.db.select().from(log).where(and(isNull(log.teamId), eq(log.season, leagueSeason))),
  ]);
  const byId = new Map(teams.map((team) => [team.id as string, team]));
  const facts = summaries.map((summary) => {
    const team = byId.get(summary.teamId) ?? null;
    const paid = summary.paid > 0 || Boolean(team?.registration?.paid);
    const status: Exclude<LogStatus, "all"> = paid ? "paid" : summary.status === "claimed" || summary.status === "pending" ? "waiting" : summary.status;
    const open = !paid && !team?.withdrawnAt;
    const problems = ([summary.paid > 1 && "twice", summary.mismatches > 0 && "mismatch", open && status === "failed" && "failed", open && status === "expired" && "expired"] as const)
      .filter((problem): problem is Exclude<typeof problem, false> => Boolean(problem));
    return { summary, team, paid, status, open, problems: problems as LogProblem[] };
  });
  return { facts, byTeam: new Map(facts.map((fact) => [fact.summary.teamId as string, fact])), teamless: teamless.filter((event) => event.season === leagueSeason) };
}

/**
 * The teams `search`, `wave` and `track` keep: by name or code, the captain's email when the search holds "@", or our
 * reference or Ngonlenin's id, exactly, read through their indexes. `null` when none of the three is set.
 */
async function teamsFound(ctx: QueryCtx, facts: Fact[], filters: LogFilters) {
  const { search, wave, track } = filters;
  if (!search && wave === "all" && track === "all") return null;
  const kept = facts.filter((fact) => (wave === "all" || fact.team?.registrationLock?.wave === wave) && (track === "all" || fact.team?.track === track));
  if (!search) return new Set(kept.map((fact) => fact.summary.teamId as string));
  const term = search.toLowerCase();
  const found = new Set(kept.filter((fact) => fact.team && (fact.team.name.toLowerCase().includes(term) || fact.team.code.toLowerCase().includes(term))).map((fact) => fact.summary.teamId as string));
  if (search.includes("@")) {
    const rest = kept.filter((fact) => !found.has(fact.summary.teamId) && fact.team?.captainId);
    const emails = await emailsOf(ctx.db, rest.map((fact) => fact.team!.captainId!));
    for (const fact of rest) if (emails.get(fact.team!.captainId!)?.toLowerCase().includes(term)) found.add(fact.summary.teamId);
  }
  const attempts = await Promise.all([
    eq(leaguePayments.reference, search.toUpperCase()), eq(leaguePayments.paymentTransactionId, search),
  ].map((condition) => ctx.db.select({ teamId: leaguePayments.teamId }).from(leaguePayments)
    .where(condition).orderBy(leaguePayments.creationTime, leaguePayments.id).limit(1).then(([first]) => first)));
  const keptIds = new Set(kept.map((fact) => fact.summary.teamId as string));
  for (const attempt of attempts) if (attempt && keptIds.has(attempt.teamId)) found.add(attempt.teamId);
  return found;
}

/** The teams `found` keeps, how many have each status now, and how many have a problem: the quick filters' counts. */
function teamCounts(facts: Fact[], found: Set<string> | null) {
  const inFound = facts.filter((fact) => !found || found.has(fact.summary.teamId));
  const counts = Object.fromEntries(logStatuses.map((status) => [status, status === "all" ? inFound.length : inFound.filter((fact) => fact.status === status).length])) as Record<LogStatus, number>;
  return { inFound, counts, problems: inFound.filter((fact) => fact.problems.length > 0).length };
}

/** What makes an event a problem: as it was written, or an expiry of a team that has not paid since and has not withdrawn. */
function problemOf(event: typeof log.$inferSelect, fact: Fact | undefined): LogProblem | null {
  return event.problem ?? (event.kind === "expired" && fact?.open ? "expired" : null);
}

/**
 * The season's events that pass `keep`, newest first: the teams' own events when there are few (`teams`), else the
 * season's in time order, by kind when `kind` is set, cut to the date range. At most `scanCap` events are read; `capped`
 * says the range held more. `loose` adds the webhooks with no team whose Ngonlenin id is the search.
 */
async function eventsWhere(ctx: QueryCtx, filters: LogFilters, teams: Set<string> | null, keep: (event: typeof log.$inferSelect) => boolean, loose = false) {
  const { start, end } = dayRange(filters.from, filters.to);
  const small = teams && teams.size <= fewTeams;
  const range = and(eq(log.season, leagueSeason), gte(log.at, start), lt(log.at, end),
    filters.kind === "all" ? undefined : eq(log.kind, filters.kind),
    small ? or(inArray(log.teamId, [...teams]), loose && filters.search
      ? and(isNull(log.teamId), eq(log.transactionId, filters.search)) : undefined) : undefined);
  const rows = ctx.db.select().from(log).where(range).orderBy(...newest);
  if (small) return { events: (await rows).filter(keep), capped: false };
  const read = await rows.limit(scanCap + 1);
  return { events: read.slice(0, scanCap).filter((event) => (!teams || (event.teamId !== null && teams.has(event.teamId))) && keep(event)), capped: read.length > scanCap };
}

/** The filters as the URL gives them, the season's teams, and the log's totals. */
async function staffRead(ctx: QueryCtx, raw: Record<keyof LogFilters, string>) {
  const filters = logFiltersFrom(raw);
  const season = await readSeason(ctx);
  return { filters, season, totals: { teams: season.facts.length, events: season.facts.reduce((sum, fact) => sum + fact.summary.events, 0) + season.teamless.length, unmatched: season.teamless.filter((event) => event.problem === "unmatched").length } };
}

/** The name of a captain or staff member who acted, from their participant or member profile; read once per person. */
function namesOf(ctx: QueryCtx) {
  const names = new Map<string, Promise<string | null>>();
  return (ownerId: string | null) => {
    if (!ownerId) return Promise.resolve(null);
    if (!names.has(ownerId)) {
      names.set(ownerId, (async () => {
        const participant = unique(await ctx.db.select({ name: leagueParticipants.fullName }).from(leagueParticipants)
          .where(and(eq(leagueParticipants.ownerId, ownerId), eq(leagueParticipants.season, leagueSeason))).limit(2), "participant for account and season");
        if (participant) return participant.name;
        const member = unique(await ctx.db.select({ name: memberProfiles.fullName }).from(memberProfiles).where(eq(memberProfiles.ownerId, ownerId)).limit(2), "profile for account");
        return member?.name ?? null;
      })());
    }
    return names.get(ownerId)!;
  };
}

/** An event as staff read it: what it holds, its team, who acted by name, and why it needs a person. */
async function eventRow(event: typeof log.$inferSelect, fact: Fact | undefined, nameOf: ReturnType<typeof namesOf>) {
  const team = fact?.team;
  return {
    id: event.id, at: event.at, kind: event.kind, paymentId: event.paymentId ?? null, team: event.teamId ? { id: event.teamId, name: team?.name ?? null, code: team?.code ?? null } : null,
    actor: event.actor, actorName: event.actor === "captain" || event.actor === "staff" ? await nameOf(event.actorId) : null, source: event.source,
    statusBefore: event.statusBefore ?? null, statusAfter: event.statusAfter ?? null, amount: event.amount ?? null, price: event.price ?? null, fee: event.fee ?? null,
    amountRead: event.amountRead ?? null, readStatus: event.readStatus ?? null, method: event.method ?? null, bank: event.bank ?? null, wave: event.wave ?? null,
    reference: event.reference ?? null, transactionId: event.transactionId ?? null, requestId: event.requestId ?? null, vaNumber: event.vaNumber ?? null,
    expiresAt: event.expiresAt ?? null, payBy: event.payBy ?? null, payByBefore: event.payByBefore ?? null, reason: event.reason ?? null,
    webhookOutcome: event.webhookOutcome ?? null, problem: problemOf(event, fact), rebuilt: event.rebuilt,
  };
}
export type LogEventRow = Awaited<ReturnType<typeof eventRow>>;

/**
 * The log grouped by team (#838), the default view, for holders of `league.view`: one page of the teams with payment
 * activity, the latest first, after the filters. Search, wave, category, status and "Hanya masalah" pick teams by what
 * they are now; what happened, how it was paid and the dates pick the teams with at least one such event, and `matches`
 * counts them. `counts` gives each status, and `problems` the teams with one, after the search, wave and category.
 *
 * Without a filter on events it reads the season's team rows and teams, and the few events with no team. Filtering by
 * events adds the teams' own events when 25 or fewer are left, else at most `scanCap` events.
 */
export const teams = query({
  args: t.Object({ ...filterArgs, ...pageArgs }),
  handler: async (ctx, { page, pageSize, ...raw }) => {
    await requirePermission(ctx, "league.view");
    const { filters, season, totals } = await staffRead(ctx, raw);
    const found = await teamsFound(ctx, season.facts, filters);
    const { inFound, counts, problems } = teamCounts(season.facts, found);
    let shown = inFound.filter((fact) => (filters.status === "all" || fact.status === filters.status) && (filters.problems === "all" || fact.problems.length > 0));
    const matches = new Map<string, number>();
    let capped = false;
    if (filtersEvents(filters)) {
      const ids = new Set(shown.map((fact) => fact.summary.teamId as string));
      const result = await eventsWhere(ctx, filters, ids, (event) => Boolean(event.teamId) && (filters.kind === "all" || event.kind === filters.kind) && paidBy({ method: event.method ?? undefined, bank: event.bank ?? undefined }, filters.method));
      for (const event of result.events) matches.set(event.teamId!, (matches.get(event.teamId!) ?? 0) + 1);
      shown = shown.filter((fact) => matches.has(fact.summary.teamId));
      capped = result.capped;
    }
    const slice = pageSlice(shown.length, page, pageSize);
    const test = ctx.config.leaguePaymentTest;
    return {
      rows: shown.slice(slice.start, slice.end).map(({ summary, team, status, problems }) => {
        const lock = team?.registrationLock;
        return {
          teamId: summary.teamId, name: team?.name ?? null, code: team?.code ?? null, track: team ? trackName(team.track) : null, wave: lock?.wave ?? null,
          status, attempts: summary.attempts, events: summary.events, matches: matches.get(summary.teamId) ?? null, lastAt: summary.lastAt, lastKind: summary.lastKind,
          // The total paid once paid, else the registration fee the lock asks for.
          amount: status === "paid" ? summary.amount ?? null : lock ? amountDue(lock, test) : null, problems, withdrawn: Boolean(team?.withdrawnAt), imported: Boolean(team?.registration?.paid && !summary.paid),
        };
      }),
      counts, problems, totals, capped,
      total: shown.length, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount,
    };
  },
});

/**
 * "Semua kejadian" (#838), for holders of `league.view`: one page of every event of the season, newest first, after the
 * filters. Search, wave, category and status pick the teams; the rest pick events, and "Hanya masalah" the events that
 * need a person. `counts` and `problems` count teams, as the grouped view's do, so both views show the same quick filters. Without a filter but kind, the total comes from the team rows and only the page is read, through the
 * index; with one, at most `scanCap` events are read, or the few teams' own.
 */
export const events = query({
  args: t.Object({ ...filterArgs, ...pageArgs }),
  handler: async (ctx, { page, pageSize, ...raw }) => {
    await requirePermission(ctx, "league.view");
    const { filters, season, totals } = await staffRead(ctx, raw);
    const nameOf = namesOf(ctx);
    const factOf = (event: typeof log.$inferSelect) => event.teamId ? season.byTeam.get(event.teamId) : undefined;
    let found = await teamsFound(ctx, season.facts, filters);
    const { counts, problems } = teamCounts(season.facts, found);
    if (filters.status !== "all") found = new Set(season.facts.filter((fact) => fact.status === filters.status && (!found || found.has(fact.summary.teamId))).map((fact) => fact.summary.teamId as string));
    const plain = !found && filters.method === "all" && !filters.from && !filters.to && filters.problems === "all";
    if (plain) {
      const kind = filters.kind;
      const total = kind === "all" ? totals.events : season.facts.reduce((sum, fact) => sum + (fact.summary.kinds[kind] ?? 0), 0) + season.teamless.filter((event) => event.kind === kind).length;
      const slice = pageSlice(total, page, pageSize);
      const read = await ctx.db.select().from(log).where(and(eq(log.season, leagueSeason), kind === "all" ? undefined : eq(log.kind, kind)))
        .orderBy(...newest).limit(slice.pageSize).offset(slice.start);
      return { rows: await Promise.all(read.map((event) => eventRow(event, factOf(event), nameOf))), counts, problems, totals, capped: false, total, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount };
    }
    const keep = (event: typeof log.$inferSelect) => (filters.kind === "all" || event.kind === filters.kind) && paidBy({ method: event.method ?? undefined, bank: event.bank ?? undefined }, filters.method)
      && (filters.problems === "all" || problemOf(event, factOf(event)) !== null);
    // The webhooks no attempt knows have no team: a search for their id finds them, a filter by team does not.
    const loose = filters.status === "all" && filters.wave === "all" && filters.track === "all";
    const { events, capped } = await eventsWhere(ctx, filters, found, keep, loose);
    const slice = pageSlice(events.length, page, pageSize);
    return {
      rows: await Promise.all(events.slice(slice.start, slice.end).map((event) => eventRow(event, factOf(event), nameOf))),
      counts, problems, totals, capped, total: events.length, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount,
    };
  },
});

/** One team's events, newest first, a page at a time (#838), for holders of `league.view`: the team's own index range and its row. */
export const timeline = query({
  args: t.Object({ teamId: t.String(), ...pageArgs }),
  handler: async (ctx, { teamId, page, pageSize }) => {
    await requirePermission(ctx, "league.view");
    const [events, summary, team] = await Promise.all([
      ctx.db.select().from(log).where(eq(log.teamId, teamId)).orderBy(...newest),
      ctx.db.select().from(summariesTable).where(eq(summariesTable.teamId, teamId)).limit(2).then((rows) => unique(rows, "payment summary for team")),
      ctx.db.select().from(leagueTeams).where(eq(leagueTeams.id, teamId)).limit(1).then(([row]) => row ?? null),
    ]);
    const paid = (summary?.paid ?? 0) > 0 || Boolean(team?.registration?.paid);
    const fact = { open: !paid && !team?.withdrawnAt } as Fact;
    const nameOf = namesOf(ctx);
    const slice = pageSlice(events.length, page, pageSize);
    return {
      rows: await Promise.all(events.slice(slice.start, slice.end).map((event) => eventRow(event, { ...fact, team }, nameOf))),
      total: events.length, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount,
    };
  },
});
