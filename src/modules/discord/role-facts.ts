import { and, eq } from "drizzle-orm";
import type { DiscordRoleFacts } from "../../../packages/shared/src/lib/discord-roles";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { leagueTeamMembers, leagueTeams } from "../../db/schema/league";
import type { QueryCtx } from "../../functions";
import { accountAccess } from "../access/permissions";

/** This season's category, including entrants without a member profile. Withdrawn teams grant no roles. */
export async function leagueTrackOf({ db }: QueryCtx, ownerId: string) {
  const [team] = await db.select({ track: leagueTeams.track, withdrawnAt: leagueTeams.withdrawnAt })
    .from(leagueTeamMembers).innerJoin(leagueTeams, eq(leagueTeamMembers.teamId, leagueTeams.id))
    .where(and(eq(leagueTeamMembers.ownerId, ownerId), eq(leagueTeamMembers.season, leagueSeason), eq(leagueTeams.season, leagueSeason)))
    .orderBy(leagueTeamMembers.creationTime, leagueTeamMembers.id).limit(1);
  return team && !team.withdrawnAt ? team.track : null;
}

/** The bot's status and role sync use the same definition, including a staff-confirmed tag and a verified owner. */
export async function roleFactsOf(ctx: QueryCtx, ownerId: string): Promise<DiscordRoleFacts | null> {
  const access = await accountAccess(ctx, ownerId);
  if (!access?.user.emailVerified) return null;
  const { profile } = access;
  return {
    onboarded: Boolean(profile?.completedAt), active: access.active,
    memberType: profile?.memberType, division: profile?.division, tagConfirmed: Boolean(profile?.tagConfirmedAt),
    leagueTrack: await leagueTrackOf(ctx, ownerId),
  };
}
