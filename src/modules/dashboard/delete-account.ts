import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { t } from "elysia";
import { normalizeEmail } from "../../../packages/shared/src/lib/cohort";
import { authAccount, authSession, authUser } from "../../db/schema/auth";
import { gameBests, gamePlayers, gameRuns } from "../../db/schema/bogor-run";
import { discordLinks, discordLinkTries } from "../../db/schema/discord";
import { gogoDmReads } from "../../db/schema/gogo";
import { leagueParticipants, leagueTeamMembers, leagueTeams } from "../../db/schema/league";
import { type AccountDeletionCounts, accountDeletions, memberCards, roleAssignments } from "../../db/schema/members";
import {
  appreciationReviews, appreciations, assignments, assignmentSubmissions, checkIns, cohortMentors, enrolments, gatherings,
  submissionFiles, submissionReviews, techSupportRequests,
} from "../../db/schema/programs";
import { ApiError, mutation } from "../../functions";
import { logAccess } from "../access/access-log";
import { requireNotProtected, requirePermission } from "../access/permissions";
import { notifyBoard } from "../bogor-run/notice";
import { forgetDms } from "../gogo/dms";
import { removeLink } from "../discord/links";
import { deleteFlagRows } from "../flags/board";
import { removeRow } from "../league/membership";
import { deleteProfile } from "../members/counts";
import { profileOf } from "../members/members";
import { clearPhoto } from "../members/photos";
import { memberRows } from "./rows";

/**
 * Holders of `members.delete` (owners) delete a member's account on request (`/privasi`): profile, Apresiasi, assignment
 * submissions with their files and review rows, pending uploads, Bogor Run rows, reviewer grants, role assignments, the
 * member card, check-ins and door helper grants, Tech Support requests, Tech League teams and participant profiles
 * (gdgoc-web#458), the uploaded photo and its file, flag task solves, wrong-try counts and opened tutorials, their DMs with Gogo (gdgoc-web#929), the Discord link (gdgoc-web#242),
 * and the sign-in accounts (Google's and Discord's), sessions and user. Other people's records keep the bare account ID
 * they referenced (who reviewed, who changed access), which then resolves to no name. Files go by jobs after the commit.
 * `confirmName` must match the profile name, so a stray call cannot delete anyone. One accountDeletions row keeps the counts.
 */
export const deleteAccount = mutation({
  args: t.Object({ ownerId: t.String(), confirmName: t.String() }),
  handler: async (ctx, { ownerId, confirmName }) => {
    const actor = await requirePermission(ctx, "members.delete");
    if (ownerId === actor.user.id) throw new ApiError("FORBIDDEN", "Kamu tidak bisa menghapus akunmu sendiri dari sini.", 403);
    const { db, scheduler } = ctx;
    const profile = await profileOf(db, ownerId);
    if (!profile?.completedAt) throw new ApiError("NOT_FOUND", "Member tidak ditemukan.", 404);
    const [row] = await memberRows(ctx, [profile]);
    if (row!.role === "owner") throw new ApiError("FORBIDDEN", "Akun pemilik diatur lewat konfigurasi server dan tidak bisa dihapus dari sini.", 403);
    await requireNotProtected(ctx, actor, ownerId, profile);
    if (confirmName.trim() !== profile.fullName.trim()) throw new ApiError("VALIDATION", "Ketik nama anggota persis seperti tertulis untuk konfirmasi.");

    const appreciationIds = db.select({ id: appreciations.id }).from(appreciations).where(eq(appreciations.ownerId, ownerId));
    const submissionIds = db.select({ id: assignmentSubmissions.id }).from(assignmentSubmissions).where(eq(assignmentSubmissions.ownerId, ownerId));
    const appreciationReviewRows = await db.delete(appreciationReviews).where(inArray(appreciationReviews.appreciationId, appreciationIds)).returning({ id: appreciationReviews.id });
    const appreciationRows = await db.delete(appreciations).where(eq(appreciations.ownerId, ownerId)).returning({ id: appreciations.id });
    const submissionReviewRows = await db.delete(submissionReviews).where(inArray(submissionReviews.submissionId, submissionIds)).returning({ id: submissionReviews.id });
    const submissionRows = await db.delete(assignmentSubmissions).where(eq(assignmentSubmissions.ownerId, ownerId)).returning({ id: assignmentSubmissions.id });
    // Attached and pending uploads alike are the owner's.
    const files = await db.delete(submissionFiles).where(eq(submissionFiles.ownerId, ownerId)).returning({ key: submissionFiles.storageId });
    if (files.length) await scheduler.runAfter(0, "assignments.purgeFiles", { keys: files.map(({ key }) => key) });
    const runs = await db.delete(gameRuns).where(eq(gameRuns.ownerId, ownerId)).returning({ id: gameRuns.id });
    const bests = await db.delete(gameBests).where(eq(gameBests.ownerId, ownerId)).returning({ id: gameBests.id });
    if (bests.length) await notifyBoard(db);
    await db.delete(gamePlayers).where(eq(gamePlayers.ownerId, ownerId));
    const reviewerGrants = await db.update(assignments).set({ reviewers: sql`array_remove(${assignments.reviewers}, ${ownerId})` })
      .where(sql`${ownerId} = any(${assignments.reviewers})`).returning({ id: assignments.id });
    // Cohort enrolments: claimed ones by account, and any still unclaimed for the account's email, which would otherwise wait for it.
    const enrolmentRows = await db.delete(enrolments).where(or(
      eq(enrolments.ownerId, ownerId),
      row!.email ? and(isNull(enrolments.ownerId), eq(enrolments.email, normalizeEmail(row!.email))) : undefined,
    )).returning({ id: enrolments.id });
    const mentorGrants = await db.delete(cohortMentors).where(eq(cohortMentors.ownerId, ownerId)).returning({ id: cohortMentors.id });
    // The card goes; its chapter year's counter does not, so its number is never given out again.
    const cards = await db.delete(memberCards).where(eq(memberCards.ownerId, ownerId)).returning({ id: memberCards.id });
    const checkInRows = await db.delete(checkIns).where(eq(checkIns.ownerId, ownerId)).returning({ id: checkIns.id });
    const helperGrants = await db.update(gatherings).set({ helpers: sql`array_remove(${gatherings.helpers}, ${ownerId})` })
      .where(sql`${ownerId} = any(${gatherings.helpers})`).returning({ id: gatherings.id });
    const requests = await db.delete(techSupportRequests).where(eq(techSupportRequests.ownerId, ownerId)).returning({ id: techSupportRequests.id });
    // Tech League: out of every team, as if leaving, so a captain's team gets a new captain or is flagged.
    const seats = await db.select({ seat: leagueTeamMembers, team: leagueTeams }).from(leagueTeamMembers)
      .leftJoin(leagueTeams, eq(leagueTeams.id, leagueTeamMembers.teamId)).where(eq(leagueTeamMembers.ownerId, ownerId));
    for (const { seat, team } of seats) {
      if (team) await removeRow(ctx, team, seat);
      else await db.delete(leagueTeamMembers).where(eq(leagueTeamMembers.id, seat.id));
    }
    const participants = await db.delete(leagueParticipants).where(eq(leagueParticipants.ownerId, ownerId)).returning({ id: leagueParticipants.id });
    const photos = Number(await clearPhoto(ctx, profile));
    const assigned = await db.delete(roleAssignments).where(eq(roleAssignments.ownerId, ownerId)).returning({ id: roleAssignments.id });
    const flags = await deleteFlagRows(ctx, ownerId);
    // Their DMs with Gogo, by the Discord account they linked (gdgoc-web#929), so before the link goes.
    const [link] = await db.select({ discordId: discordLinks.discordId }).from(discordLinks).where(eq(discordLinks.ownerId, ownerId));
    if (link) await forgetDms(ctx, link.discordId);
    await db.delete(gogoDmReads).where(eq(gogoDmReads.ownerId, ownerId));
    // The member stays in the Discord server without the roles the site manages; the site's link goes, and the Discord
    // account row with the others below.
    const unlinkedAccounts = await removeLink(ctx, ownerId);
    await db.delete(discordLinkTries).where(eq(discordLinkTries.ownerId, ownerId));
    await deleteProfile(db, profile.id);
    const sessions = await db.delete(authSession).where(eq(authSession.userId, ownerId)).returning({ id: authSession.id });
    const accounts = await db.delete(authAccount).where(eq(authAccount.userId, ownerId)).returning({ id: authAccount.id });
    await db.delete(authUser).where(eq(authUser.id, ownerId));

    const counts: Required<AccountDeletionCounts> = {
      appreciations: appreciationRows.length, appreciationReviews: appreciationReviewRows.length, submissions: submissionRows.length,
      submissionReviews: submissionReviewRows.length, files: files.length, gameRuns: runs.length, gameBests: bests.length,
      reviewerGrants: reviewerGrants.length, sessions: sessions.length, accounts: accounts.length, enrolments: enrolmentRows.length,
      mentorGrants: mentorGrants.length, cards: cards.length, checkIns: checkInRows.length, helperGrants: helperGrants.length,
      techSupportRequests: requests.length, photos, leagueTeams: seats.length, ...flags, discordLinks: unlinkedAccounts,
      leagueParticipants: participants.length, roleAssignments: assigned.length,
    };
    await db.insert(accountDeletions).values({ deletedAt: Date.now(), deletedBy: actor.user.id, counts });
    await logAccess(ctx, { actorId: actor.user.id, targetId: ownerId, change: "deleted", from: row!.protected ? "admin" : "member", to: "deleted" });
    return counts;
  },
});
