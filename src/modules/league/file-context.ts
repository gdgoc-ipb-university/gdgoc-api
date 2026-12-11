import { and, eq } from "drizzle-orm";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { leagueParticipants, leagueTeamMembers } from "../../db/schema/league";
import { memberProfiles } from "../../db/schema/members";
import { unique } from "../../db/unique";
import type { QueryCtx } from "../../functions";

export async function teamOf({ db }: QueryCtx, ownerId: string, season: string) {
  const [row] = await db.select({ id: leagueTeamMembers.teamId }).from(leagueTeamMembers)
    .where(and(eq(leagueTeamMembers.ownerId, ownerId), eq(leagueTeamMembers.season, season)))
    .orderBy(leagueTeamMembers.creationTime, leagueTeamMembers.id).limit(1);
  return row?.id ?? null;
}

export async function profileName({ db }: QueryCtx, ownerId: string) {
  const participant = unique(await db.select({ name: leagueParticipants.fullName }).from(leagueParticipants)
    .where(and(eq(leagueParticipants.ownerId, ownerId), eq(leagueParticipants.season, leagueSeason))).limit(2), "participant for account and season");
  if (participant) return participant.name;
  return unique(await db.select({ name: memberProfiles.fullName }).from(memberProfiles)
    .where(eq(memberProfiles.ownerId, ownerId)).limit(2), "profile for account")?.name || "Peserta";
}
