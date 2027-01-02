import { and, desc, eq, inArray } from "drizzle-orm";
import { t } from "elysia";
import { accessAreaChanges, accessAreas } from "../../../packages/shared/src/lib/access-log";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { after, cursorKey, pageLimit, paginationOpts, toPage } from "../../db/paginate";
import { authUser } from "../../db/schema/auth";
import { leagueTeamMembers, leagueTeams } from "../../db/schema/league";
import { accessLog as log, memberProfiles } from "../../db/schema/members";
import { assignments, cohorts, enrolments, gatherings } from "../../db/schema/programs";
import { query, type QueryCtx } from "../../functions";
import { literals } from "../../literals";
import { requirePermission } from "../access/permissions";

/** Rows of `table` whose `id` is one of `ids`, by id; one read however many rows a page names. */
async function byId<Row extends { id: string }>(ids: (string | null)[], read: (ids: string[]) => Promise<Row[]>) {
  const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  return new Map((wanted.length ? await read(wanted) : []).map((row) => [row.id, row]));
}

/**
 * Who each account is, for the log: the profile's name, else the sign-in account's, null for a deleted account; whether it
 * is a member (a finished profile); and otherwise the code of the Tech League team it is on this season (gdgoc-web#818).
 */
async function people({ db }: QueryCtx, ids: string[]) {
  const wanted = [...new Set(ids.filter(Boolean))];
  if (!wanted.length) return new Map<string, { name: string | null; member: boolean; teamCode: string | null }>();
  const [profiles, users, seats] = await Promise.all([
    db.select({ ownerId: memberProfiles.ownerId, name: memberProfiles.fullName, completedAt: memberProfiles.completedAt }).from(memberProfiles).where(inArray(memberProfiles.ownerId, wanted)),
    db.select({ id: authUser.id, name: authUser.name }).from(authUser).where(inArray(authUser.id, wanted)),
    db.select({ ownerId: leagueTeamMembers.ownerId, code: leagueTeams.code }).from(leagueTeamMembers)
      .innerJoin(leagueTeams, eq(leagueTeams.id, leagueTeamMembers.teamId))
      .where(and(inArray(leagueTeamMembers.ownerId, wanted), eq(leagueTeamMembers.season, leagueSeason))),
  ]);
  const profileOf = new Map(profiles.map((row) => [row.ownerId, row]));
  const userOf = new Map(users.map((row) => [row.id, row.name]));
  const codeOf = new Map(seats.map((row) => [row.ownerId, row.code]));
  return new Map(wanted.map((id) => {
    const profile = profileOf.get(id);
    const member = Boolean(profile?.completedAt);
    return [id, { name: profile?.name || userOf.get(id) || null, member, teamCode: member ? null : codeOf.get(id) ?? null }];
  }));
}

/**
 * The access log for `accessLog.view`, newest first: everyone's, or one member's, and only one area's changes when asked
 * (gdgoc-web#685), filtered in SQL so every page is full. Each row names its actor and target and says where staff see
 * the target: the member page for a member, else their Tech League team (gdgoc-web#818).
 */
export const accessLog = query({
  args: t.Object({
    ownerId: t.Optional(t.String()),
    area: t.Optional(literals(accessAreas)),
    paginationOpts,
  }),
  handler: async (ctx, { ownerId, area = "all", paginationOpts: { numItems, cursor } }) => {
    await requirePermission(ctx, "accessLog.view");
    const key = cursorKey(cursor);
    const rows = await ctx.db.select().from(log).where(and(
      ownerId !== undefined ? eq(log.targetId, ownerId) : undefined,
      area === "all" ? undefined : inArray(log.change, [...accessAreaChanges[area]]),
      key ? after([log.at, log.creationTime, log.id], key, "desc") : undefined,
    )).orderBy(desc(log.at), desc(log.creationTime), desc(log.id)).limit(pageLimit(numItems));
    const result = toPage(rows, numItems, (row) => [row.at, row.creationTime, row.id]);
    const { db } = ctx;
    const [who, assignmentOf, cohortOf, gatheringOf, enrolmentOf] = await Promise.all([
      people(ctx, result.page.flatMap((row) => [row.actorId, row.targetId, row.viewAs?.targetId ?? ""])),
      byId(result.page.map((row) => row.assignmentId), (ids) => db.select({ id: assignments.id, slug: assignments.slug, title: assignments.title }).from(assignments).where(inArray(assignments.id, ids))),
      byId(result.page.map((row) => row.cohortId), (ids) => db.select({ id: cohorts.id, name: cohorts.name, slug: cohorts.slug, roles: cohorts.roles }).from(cohorts).where(inArray(cohorts.id, ids))),
      byId(result.page.map((row) => row.gatheringId), (ids) => db.select({ id: gatherings.id, title: gatherings.title }).from(gatherings).where(inArray(gatherings.id, ids))),
      // An enrolment change for someone who has not signed in yet has no account: the oprec name stands in.
      byId(result.page.map((row) => (row.targetId ? null : row.enrolmentId)), (ids) => db.select({ id: enrolments.id, name: enrolments.name }).from(enrolments).where(inArray(enrolments.id, ids))),
    ]);
    return {
      ...result,
      page: result.page.map((row) => {
        const target = row.targetId ? who.get(row.targetId) : undefined;
        const assignment = row.assignmentId ? assignmentOf.get(row.assignmentId) : undefined;
        const cohort = row.cohortId ? cohortOf.get(row.cohortId) : undefined;
        return {
          id: row.id, at: row.at, change: row.change, from: row.from, to: row.to, detail: row.detail ?? null, actorId: row.actorId, targetId: row.targetId,
          actor: who.get(row.actorId)?.name ?? null,
          target: target ? target.name : row.enrolmentId ? enrolmentOf.get(row.enrolmentId)?.name ?? null : null,
          targetMember: target?.member ?? false, targetTeamCode: target?.teamCode ?? null,
          cohort: row.cohortId ? { name: cohort?.name ?? null, slug: cohort?.slug ?? null, roles: cohort?.roles ?? [] } : null,
          gathering: row.gatheringId ? { id: row.gatheringId, title: gatheringOf.get(row.gatheringId)?.title ?? null } : null,
          // A file opened while viewing the site as someone (gdgoc-web#810): whom the view showed.
          viewing: row.viewAs ? { detail: row.viewAs.detail, target: row.viewAs.targetId ? who.get(row.viewAs.targetId)?.name ?? null : null } : null,
          assignment: row.assignmentId ? { id: row.assignmentId, slug: assignment?.slug ?? null, title: assignment?.title ?? null } : null,
        };
      }),
    };
  },
});
