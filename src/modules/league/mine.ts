import { and, desc, eq, sql } from "drizzle-orm";
import { t } from "elysia";
import { documentProgress, leagueDocuments as rules } from "../../../packages/shared/src/lib/league-document";
import { participantPrefill } from "../../../packages/shared/src/lib/league-participant";
import { chargeOf } from "../../../packages/shared/src/lib/league-payment";
import { inviteCodePattern, leagueSeason, leagueTeamSize, teamStanding, trackName } from "../../../packages/shared/src/lib/league-team";
import { payByOf } from "../../../packages/shared/src/lib/tech-league";
import { leagueDocuments, leagueParticipants, leaguePayments, leagueSubmissionVersions, leagueTeamMembers, leagueTeams } from "../../db/schema/league";
import { memberProfiles } from "../../db/schema/members";
import { query, type QueryCtx } from "../../functions";
import { participantAccess } from "../access/permissions";
import { membershipOf } from "./teams";

export type Team = typeof leagueTeams.$inferSelect;

/** In case of a double payment, staff and participants see the earliest one. */
export async function paidAttempt({ db }: QueryCtx, teamId: string) {
  const [row] = await db.select().from(leaguePayments).where(and(eq(leaguePayments.teamId, teamId), eq(leaguePayments.status, "paid")))
    .orderBy(sql`coalesce(${leaguePayments.paidAt}, ${leaguePayments.updatedAt})`, leaguePayments.createdAt, leaguePayments.creationTime).limit(1);
  return row ?? null;
}

function paidOf(row: typeof leaguePayments.$inferSelect | null) {
  if (!row) return null;
  const { price, fee } = chargeOf({ amount: row.amount, price: row.price ?? undefined, fee: row.fee ?? undefined });
  return { amount: row.amount, price, fee, paidAt: row.paidAt ?? row.updatedAt, reference: row.reference, method: row.method };
}

export function lockOf(team: Team) {
  const lock = team.registrationLock;
  return lock ? { wave: lock.wave, price: lock.price, payBy: payByOf(lock), lockedAt: lock.lockedAt } : null;
}

export function staffLockOf(team: Team) {
  const lock = lockOf(team);
  return lock && { ...lock, guidebookAccepted: team.registrationLock?.guidebookAccepted ?? null };
}

export async function storedDocuments({ db }: QueryCtx, teamId: string) {
  return db.select().from(leagueDocuments).where(and(eq(leagueDocuments.teamId, teamId), eq(leagueDocuments.status, "stored")))
    .orderBy(leagueDocuments.createdAt, leagueDocuments.creationTime);
}

export async function documentsOf(ctx: QueryCtx, teamId: string, members: { ownerId: string }[]) {
  const stored = await storedDocuments(ctx, teamId);
  return documentProgress(members.map((member) => rules.kinds.map((kind) =>
    stored.find((row) => row.ownerId === member.ownerId && row.kind === kind.key)?.review ?? null)));
}

async function roster({ db }: QueryCtx, teamId: string) {
  return db.select({ id: leagueTeamMembers.id, ownerId: leagueTeamMembers.ownerId, joinedAt: leagueTeamMembers.joinedAt,
    participant: leagueParticipants.fullName, member: memberProfiles.fullName }).from(leagueTeamMembers)
    .leftJoin(leagueParticipants, and(eq(leagueParticipants.ownerId, leagueTeamMembers.ownerId), eq(leagueParticipants.season, leagueSeason)))
    .leftJoin(memberProfiles, eq(memberProfiles.ownerId, leagueTeamMembers.ownerId))
    .where(eq(leagueTeamMembers.teamId, teamId)).orderBy(leagueTeamMembers.joinedAt, leagueTeamMembers.creationTime, leagueTeamMembers.id);
}

export const mine = query({
  args: t.Object({}),
  handler: async (ctx) => {
    const access = await participantAccess(ctx);
    const { leagueTeamsOpen: openEarly, leaguePaymentConfigured: paymentConfigured, leaguePaymentTest: paymentTest,
      leagueSubmissionsOpen: submissionsOpenEarly, leagueSubmissionsClosesAt: submissionsClosesAt, leagueDocumentsClosesAt: documentsClosesAt } = ctx.config;
    if (!access) return { eligible: false as const, reason: "signedOut" as const, openEarly };
    if (!access.active) return { eligible: false as const, reason: "deactivated" as const };
    const row = await membershipOf(ctx, access.user.id);
    const team = row && (await ctx.db.select().from(leagueTeams).where(eq(leagueTeams.id, row.teamId)))[0];
    const member = access.profile;
    if (!access.participant) {
      const prefill = participantPrefill(member?.completedAt
        ? { ...member, completedAt: member.completedAt, institutionKind: member.institutionKind ?? undefined } : null, access.user.name);
      return { eligible: false as const, reason: "profile" as const, openEarly, prefill, teamName: team?.name ?? null };
    }
    const { fullName, institutionKind, campus, studyProgram } = access.participant;
    const common = { eligible: true as const, openEarly, paymentConfigured, paymentTest, submissionsOpenEarly, submissionsClosesAt, documentsClosesAt,
      member: Boolean(member?.completedAt), profile: { fullName, institutionKind, campus, studyProgram } };
    if (!row || !team) return { ...common, removal: access.participant.removal, team: null };
    const rows = await roster(ctx, team.id);
    const captain = team.captainId === access.user.id;
    const verification = team.handoff ? team.handoff.error ? "failed" : "checking" : null;
    const documents = await documentsOf(ctx, team.id, rows), paid = await paidAttempt(ctx, team.id);
    const [version] = await ctx.db.select({ submittedAt: leagueSubmissionVersions.submittedAt, version: leagueSubmissionVersions.version })
      .from(leagueSubmissionVersions).where(eq(leagueSubmissionVersions.teamId, team.id))
      .orderBy(desc(leagueSubmissionVersions.version), desc(leagueSubmissionVersions.creationTime)).limit(1);
    return {
      ...common, removal: null,
      team: {
        id: team.id, name: team.name, track: team.track, trackName: trackName(team.track),
        captain, inviteCode: captain && inviteCodePattern.test(team.inviteToken) ? team.inviteToken : null, trackLocked: Boolean(team.submittedAt) || verification === "checking",
        standing: teamStanding(team, rows.length), size: leagueTeamSize,
        lock: lockOf(team), registration: team.registration ? { paid: team.registration.paid } : null, paid: paidOf(paid),
        documents, accepted: !team.withdrawnAt && documents.complete && Boolean(team.registration?.paid || paid),
        withdrawnAt: team.withdrawnAt, works: { submittedAt: version?.submittedAt ?? null, changed: (version?.version ?? 0) > 1, ...(verification && { verification }) },
        members: rows.map((item) => ({
          id: item.id, name: item.participant ?? (item.member || "Peserta"), captain: item.ownerId === team.captainId,
          you: item.id === row.id, joinedAt: item.joinedAt, profile: item.participant !== null,
        })),
      },
    };
  },
});
