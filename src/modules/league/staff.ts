import { and, count, eq, gt, inArray, isNull, sql, sum } from "drizzle-orm";
import { t } from "elysia";
import { query, type QueryCtx } from "../../functions";
import { requirePermission } from "../access/permissions";
import { emailsOf } from "../../auth/accounts";
import { leagueDocuments, leagueParticipants, leaguePaymentEvents, leaguePaymentLog, leaguePaymentLogTeams,
  leaguePayments, leagueTeamMembers, leagueTeams, leagueWithdrawals } from "../../db/schema/league";
import { memberProfiles } from "../../db/schema/members";
import { staffLockOf } from "./mine";
import { compareStaffTeams, registrationFilters, standingFilters } from "../../../packages/shared/src/lib/league-staff";
import { countDocuments, matchesTeamSearch } from "../../../packages/shared/src/lib/league-review";
import { pageSlice } from "../../../packages/shared/src/lib/member-table";
import { leagueSeason, leagueTracks, registrationState, teamStanding, trackName, type RegistrationState } from "../../../packages/shared/src/lib/league-team";

// The Tech League staff page (#684). Every function reads the season in a fixed number of index ranges, whatever the
// number of teams (#471): its teams, members, payments and stored documents, and the withdrawals waiting. Names and
// emails are fetched in batches for a page, a search or the CSV export.

type Season = Awaited<ReturnType<typeof readSeason>>;

/** Each team of the season with what the staff page filters and counts on, as of `now`. */
async function readSeason(ctx: QueryCtx, now: number) {
  const [teams, members, payments, waiting, stored] = await Promise.all([
    ctx.db.select().from(leagueTeams).where(eq(leagueTeams.season, leagueSeason)).orderBy(leagueTeams.creationTime, leagueTeams.id),
    ctx.db.select().from(leagueTeamMembers).where(eq(leagueTeamMembers.season, leagueSeason))
      .orderBy(leagueTeamMembers.joinedAt, leagueTeamMembers.creationTime, leagueTeamMembers.id),
    ctx.db.selectDistinctOn([leaguePayments.teamId], { teamId: leaguePayments.teamId, amount: leaguePayments.amount,
      paidAt: leaguePayments.paidAt, updatedAt: leaguePayments.updatedAt }).from(leaguePayments)
      .where(and(eq(leaguePayments.season, leagueSeason), eq(leaguePayments.status, "paid")))
      .orderBy(leaguePayments.teamId, sql`coalesce(${leaguePayments.paidAt}, ${leaguePayments.updatedAt})`, leaguePayments.createdAt, leaguePayments.creationTime),
    ctx.db.select().from(leagueWithdrawals).where(and(eq(leagueWithdrawals.season, leagueSeason),
      eq(leagueWithdrawals.state, "waiting"), eq(leagueWithdrawals.kind, "removal"))).orderBy(leagueWithdrawals.createdAt, leagueWithdrawals.creationTime),
    ctx.db.select({ teamId: leagueDocuments.teamId, ownerId: leagueDocuments.ownerId, review: leagueDocuments.review,
      checkedAt: leagueDocuments.checkedAt, createdAt: leagueDocuments.createdAt }).from(leagueDocuments)
      .where(and(eq(leagueDocuments.season, leagueSeason), eq(leagueDocuments.status, "stored"))),
  ]);
  const documents = countDocuments(members, stored.flatMap((row) => row.review ? [{
    teamId: row.teamId, ownerId: row.ownerId, review: row.review, at: row.checkedAt ?? row.createdAt,
  }] : []));
  const paid = new Map(payments.map((row) => [row.teamId, row]));
  const rowsOf = groupBy(members, (row) => row.teamId);
  // The captain's waiting requests to remove a member (#672), the oldest first, as the index keeps them.
  const removalsOf = groupBy(waiting, (row) => row.teamId);
  return teams.map((team) => {
    const rows = rowsOf.get(team.id) ?? [];
    const counted = documents.get(team.id);
    const lock = staffLockOf(team);
    const payment = paid.get(team.id) ?? null;
    const document = { accepted: counted?.accepted ?? 0, needed: counted?.needed ?? 0 };
    const removals = removalsOf.get(team.id) ?? [];
    return {
      team, rows, lock, payment, standing: teamStanding(team, rows.length), registration: registrationState({ registration: team.registration ?? null, lock, paid: payment }, now),
      documents: document, accepted: !team.withdrawnAt && Boolean(team.registration?.paid || payment) && document.needed > 0 && document.accepted === document.needed,
      removals, removalSince: removals.length ? removals[0].checkedAt ?? removals[0].createdAt : null, name: team.name, trackName: trackName(team.track),
    };
  });
}

function groupBy<T>(rows: T[], key: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) { const id = key(row); const group = groups.get(id); if (group) group.push(row); else groups.set(id, [row]); }
  return groups;
}

/** Fetch fallback names for old rosters and membership flags in two batches, including the removal requests. */
async function people({ db }: QueryCtx, facts: Season) {
  const ids = [...new Set(facts.flatMap(({ team, rows, removals }) => [
    ...rows.map((row) => row.ownerId), ...(team.captainId ? [team.captainId] : []),
    ...removals.flatMap((row) => row.targetId ? [row.ownerId, row.targetId] : [row.ownerId]),
  ]))];
  const participants = await db.select({ id: leagueParticipants.ownerId, name: leagueParticipants.fullName }).from(leagueParticipants)
    .where(and(eq(leagueParticipants.season, leagueSeason), inArray(leagueParticipants.ownerId, ids)));
  const profiles = await db.select({ id: memberProfiles.ownerId, name: memberProfiles.fullName, completed: memberProfiles.completedAt })
    .from(memberProfiles).where(inArray(memberProfiles.ownerId, ids));
  const names = new Map(participants.map((row) => [row.id, row.name]));
  const members = new Map(profiles.map((row) => [row.id, row]));
  return { names, member: (id: string) => !!members.get(id)?.completed, nameOf: (id: string) => names.get(id) ?? (members.get(id)?.name || "Peserta") };
}

/**
 * One page of the season's teams for holders of `league.view`, in `track`, of `standing` and in `registration`, whose
 * name, code or a member's name holds `search`, or the captain's email when the search holds "@". `counts` gives each
 * registration state's number of teams after the search, track and standing, and `all` their sum; `season` the whole
 * season by track for the page's header. A team whose captain asked to remove a member comes first (`compareStaffTeams`).
 *
 * Each row: the team, where it stands, its registration and "Daftar"'s lock (#459), its documents in numbers and
 * whether it is "Diterima" (#520), its members by name with whether each is a member, for the link to their page
 * (#458), and the captain as the team's one contact; teammates' emails are not shown. `pendingRemovals` are the
 * captain's requests to remove a member that wait for staff (#672): the request (for `leagueWithdrawals.download` and
 * `leagueWithdrawals.decide`), the member, who asked, the reason, when, and the statement's file.
 */
export const teams = query({
  args: t.Object({
    search: t.String(), track: t.String(),
    standing: t.Union(standingFilters.map((value) => t.Literal(value))), registration: t.Union(registrationFilters.map((value) => t.Literal(value))),
    page: t.Number(), pageSize: t.Number(),
  }),
  handler: async (ctx, { search, track, standing, registration, page, pageSize }) => {
    await requirePermission(ctx, "league.view");
    const term = search.trim().slice(0, 80);
    const season = await readSeason(ctx, Date.now());
    // A member's name only matters to a search, so the participants are read only then, and the captains' emails only
    // for a search that looks like one.
    const allContacts = term ? await people(ctx, season) : null;
    const inFilters = season.filter((fact) => (track === "all" || fact.team.track === track) && (standing === "all" || fact.standing === standing));
    const byName = new Set(inFilters.filter((fact) => matchesTeamSearch(term, fact.team, fact.rows.map((row) => allContacts?.names.get(row.ownerId) ?? ""))));
    const byEmail = new Set<Season[number]>();
    if (term.includes("@")) {
      const rest = inFilters.filter((fact) => !byName.has(fact) && fact.team.captainId);
      const emails = await emailsOf(ctx.db, rest.map((fact) => fact.team.captainId!));
      for (const fact of rest) if (emails.get(fact.team.captainId!)?.toLowerCase().includes(term.toLowerCase())) byEmail.add(fact);
    }
    const found = inFilters.filter((fact) => byName.has(fact) || byEmail.has(fact));
    const counts = Object.fromEntries((["none", "pending", "lapsed", "paid"] as const).map((key) => [key, found.filter((fact) => fact.registration === key).length])) as Record<RegistrationState, number>;
    const shown = (registration === "all" ? found : found.filter((fact) => fact.registration === registration)).sort(compareStaffTeams);
    const slice = pageSlice(shown.length, page, pageSize);
    const facts = shown.slice(slice.start, slice.end);
    const contacts = allContacts ?? await people(ctx, facts);
    const emails = await emailsOf(ctx.db, facts.flatMap((fact) => fact.team.captainId ?? []));
    return {
      rows: facts.map((fact) => teamRow(fact, emails, contacts)),
      counts, all: found.length, total: shown.length, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount,
      season: {
        teams: season.length, people: season.reduce((sum, fact) => sum + fact.rows.length, 0),
        tracks: leagueTracks.map(({ key }) => {
          const inTrack = season.filter((fact) => fact.team.track === key);
          return { track: key, name: trackName(key), teams: inTrack.length, paid: inTrack.filter((fact) => fact.registration === "paid").length, forming: inTrack.filter((fact) => fact.standing === "forming").length };
        }),
      },
    };
  },
});


function teamRow(fact: Season[number], emails: Map<string, string>, contacts: Awaited<ReturnType<typeof people>>) {
  const { team } = fact;
  const { nameOf: named } = contacts;
  const members = fact.rows.map(({ ownerId }) => ({
    ownerId, name: named(ownerId), captain: ownerId === team.captainId, member: contacts.member(ownerId),
  }));
  return {
    id: team.id, name: team.name, code: team.code, track: team.track, trackName: fact.trackName, standing: fact.standing, registration: fact.registration,
    lock: fact.lock, documents: fact.documents, accepted: fact.accepted, withdrawnAt: team.withdrawnAt ?? null, submittedAt: team.submittedAt ?? null,
    captain: team.captainId ? { name: named(team.captainId), email: emails.get(team.captainId) ?? null } : null,
    members,
    pendingRemovals: fact.removals.map((row) => ({
      withdrawalId: row.id, ownerId: row.targetId ?? "", member: row.targetId ? named(row.targetId) : "Peserta", captain: named(row.ownerId),
      reason: row.captainReason ?? "", askedAt: row.checkedAt ?? row.createdAt, file: { name: row.name, size: row.size },
    })),
  };
}

/**
 * The tab counts and what needs a person, for holders of `league.view`: the season's teams, payment attempts and the
 * paid payments to check, as the Pembayaran tab lists them (Ngonlenin's reports that match no attempt or not its total,
 * and teams that paid twice), the payment log's events (#838), and the teams that handed in works. `withdrawals`
 * counts every request staff decide on and those still waiting, with the captains' requests to remove a member among
 * them (#672), for holders of `league.withdrawals.review` only; null for others.
 */
export const summary = query({
  args: t.Object({}),
  handler: async (ctx) => {
    const access = await requirePermission(ctx, "league.view");
    const { db } = ctx;
    const [teams] = await db.select({ total: count(), works: count(leagueTeams.submittedAt) }).from(leagueTeams)
      .where(eq(leagueTeams.season, leagueSeason));
    const [payments] = await db.select({ attempts: count() }).from(leaguePayments).where(eq(leaguePayments.season, leagueSeason));
    const repeated = db.select({ teamId: leaguePayments.teamId }).from(leaguePayments)
      .where(and(eq(leaguePayments.season, leagueSeason), eq(leaguePayments.status, "paid")))
      .groupBy(leaguePayments.teamId).having(gt(count(), 1)).as("repeated");
    const [twice] = await db.select({ total: count() }).from(repeated);
    const [events] = await db.select({ total: count() }).from(leaguePaymentEvents)
      .where(inArray(leaguePaymentEvents.outcome, ["unmatched", "mismatch"]));
    const [log] = await db.select({ total: sum(leaguePaymentLogTeams.events) }).from(leaguePaymentLogTeams)
      .where(eq(leaguePaymentLogTeams.season, leagueSeason));
    const [loose] = await db.select({ total: count() }).from(leaguePaymentLog)
      .where(and(isNull(leaguePaymentLog.teamId), eq(leaguePaymentLog.season, leagueSeason)));
    let withdrawals = null;
    if (access.permissions.has("league.withdrawals.review")) {
      const [totals] = await db.select({
        all: count(), waiting: sql<number>`count(*) filter (where ${leagueWithdrawals.state} = 'waiting')`.mapWith(Number),
        removals: sql<number>`count(*) filter (where ${leagueWithdrawals.state} = 'waiting' and ${leagueWithdrawals.kind} = 'removal')`.mapWith(Number),
      }).from(leagueWithdrawals).where(and(eq(leagueWithdrawals.season, leagueSeason), inArray(leagueWithdrawals.state, ["waiting", "confirmed", "refused"])));
      withdrawals = totals;
    }
    return { teams: teams.total, works: teams.works, withdrawals,
      payments: { attempts: payments.attempts, check: events.total + twice.total, log: Number(log.total) + loose.total } };
  },
});

/**
 * Every team of the season as the CSV and the import read them (#183), for holders of `league.view`: what the Tim tab
 * shows, with every member's name and the captain's email, read in one go when staff download or import.
 */
export const exportTeams = query({
  args: t.Object({}),
  handler: async (ctx) => {
    await requirePermission(ctx, "league.view");
    const season = await readSeason(ctx, Date.now());
    const { nameOf } = await people(ctx, season);
    const emails = await emailsOf(ctx.db, season.flatMap((fact) => fact.team.captainId ?? []));
    return season.map((fact) => {
      const { team } = fact;
      return {
        code: team.code, name: team.name, trackName: fact.trackName, standing: fact.standing, createdAt: team.createdAt,
        registration: team.registration ? { paid: team.registration.paid } : null, lock: fact.lock,
        paid: fact.payment ? { amount: fact.payment.amount, paidAt: fact.payment.paidAt ?? fact.payment.updatedAt } : null,
        captain: team.captainId ? { name: nameOf(team.captainId), email: emails.get(team.captainId) ?? null } : null,
        members: fact.rows.map((row) => ({ name: nameOf(row.ownerId), captain: row.ownerId === team.captainId })),
        documents: fact.documents, accepted: fact.accepted, withdrawnAt: team.withdrawnAt ?? null,
      };
    });
  },
});
