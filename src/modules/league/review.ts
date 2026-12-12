import { and, eq } from "drizzle-orm";
import { t } from "elysia";
import { leagueDocuments, leagueParticipants, leaguePayments, leagueTeamMembers, leagueTeams, leagueWithdrawals, memberProfiles } from "../../db/schema";
import { mutation, query, type MutationCtx } from "../../functions";
import { logAccess } from "../access/access-log";
import { requirePermission } from "../access/permissions";
import { notifyDocuments } from "./documents";
import { profileName } from "./file-context";
import { staffLockOf, storedDocuments } from "./mine";
import { membersOf, membershipOf } from "./teams";
import { fail, isRegistered } from "./writer";
import { documentKind, documentProgress, leagueDocuments as rules, maxReasonLength } from "../../../packages/shared/src/lib/league-document";
import { compareReviewRows, countDocuments, filterReviewFacts, levelFilters, matchesTeamSearch, noReviewFilters, requestFilters, reviewFilters, reviewKinds, reviewRegistrations, reviewStateIn, reviewStateOf, teamLevel, type ReviewFilters, type ReviewKind } from "../../../packages/shared/src/lib/league-review";
import { pageSlice } from "../../../packages/shared/src/lib/member-table";
import { leagueSeason, registrationState, trackName } from "../../../packages/shared/src/lib/league-team";

export async function documentLabel(ctx: MutationCtx, document: typeof leagueDocuments.$inferSelect, team: typeof leagueTeams.$inferSelect) {
  return `${documentKind(document.kind)?.label ?? document.kind} · ${await profileName(ctx, document.ownerId)}, tim “${team.name}”`;
}

const literals = <T extends string>(values: readonly T[]) => t.Union(values.map((value) => t.Literal(value)));

/**
 * The season's teams for holders of `league.documents.review`, one row per team: its documents in numbers, where they
 * stand (`reviewStateOf`), since when the oldest waiting one has waited, where it stands with registration, whether a
 * withdrawal or removal request waits (`requests`), and whether the team is "Diterima".
 *
 * One page of the teams in `state` (or all) whose name, code or a member's name holds `search`, in `track`,
 * `registration`, `level` and `requests`; what waits longest first. `kind` narrows the documents counted, so the state,
 * the numbers and the wait are that kind's, while "Diterima" still needs every kind. `counts` gives each state's number
 * of teams in the other filters, and `options` each select's options' (#786). The filters other than the first three
 * are optional, so a page from before them keeps working while the frontend and Convex deploy apart.
 *
 * It reads the season in a fixed number of index ranges, whatever the number of teams: the teams, their members, the
 * stored documents, the payments and the waiting requests (#471, #667). The participants, for a member's name and level,
 * are a fifth more and only read for a search or a level, so `options.level` is null without one.
 */
export const reviewTeams = query({
  args: t.Object({
    search: t.String(), state: literals(reviewFilters), track: t.String(),
    kind: t.Optional(literals(reviewKinds)), registration: t.Optional(literals(reviewRegistrations)), level: t.Optional(literals(levelFilters)), requests: t.Optional(literals(requestFilters)),
    page: t.Number(), pageSize: t.Number(),
  }),
  handler: async (ctx, { search, page, pageSize, ...given }) => {
    await requirePermission(ctx, "league.documents.review");
    const filters: ReviewFilters = { ...noReviewFilters, ...Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined)) } as ReviewFilters;
    const term = search.trim().slice(0, 80);
    const now = Date.now();
    const levels = Boolean(term) || filters.level !== "all";
    const [teams, members, payments, requests, participants, stored] = await Promise.all([
      ctx.db.select().from(leagueTeams).where(eq(leagueTeams.season, leagueSeason)),
      ctx.db.select().from(leagueTeamMembers).where(eq(leagueTeamMembers.season, leagueSeason)),
      ctx.db.select().from(leaguePayments).where(eq(leaguePayments.season, leagueSeason)),
      ctx.db.select().from(leagueWithdrawals).where(and(eq(leagueWithdrawals.season, leagueSeason), eq(leagueWithdrawals.state, "waiting"))),
      levels ? ctx.db.select().from(leagueParticipants).where(eq(leagueParticipants.season, leagueSeason)) : [],
      ctx.db.select().from(leagueDocuments).where(and(eq(leagueDocuments.season, leagueSeason), eq(leagueDocuments.status, "stored"))),
    ]);
    const documents = stored.filter((row) => row.status === "stored" && row.review).map((row) => ({ teamId: row.teamId, ownerId: row.ownerId, kind: row.kind, review: row.review!, at: row.checkedAt ?? row.createdAt }));
    const counted = new Map(reviewKinds.map((kind) => [kind, kind === "all" ? countDocuments(members, documents) : countDocuments(members, documents.filter((row) => row.kind === kind), 1)]));
    const paidRows = new Map(payments.filter((row) => row.status === "paid").map((row) => [row.teamId as string, row]));
    const waitingRequests = new Set(requests.map((row) => row.teamId as string));
    const profiles = new Map(participants.filter((row) => row.season === leagueSeason).map((row) => [row.ownerId, row]));
    const rowsOf = new Map<string, typeof members>();
    for (const row of members) { const rows = rowsOf.get(row.teamId); if (rows) rows.push(row); else rowsOf.set(row.teamId, [row]); }
    const facts = teams.flatMap((team) => {
      const rows = rowsOf.get(team.id) ?? [];
      if (!matchesTeamSearch(term, team, rows.map((row) => profiles.get(row.ownerId)?.fullName ?? ""))) return [];
      const withdrawn = Boolean(team.withdrawnAt);
      const of = (kind: ReviewKind) => counted.get(kind)!.get(team.id) ?? { needed: 0, accepted: 0, waiting: 0, again: 0, missing: 0, waitingSince: null, lastUploadAt: null };
      return [{
        team, rows, withdrawn, track: team.track, requests: waitingRequests.has(team.id),
        registration: registrationState({ registration: team.registration ?? null, lock: staffLockOf(team), paid: paidRows.get(team.id) ?? null }, now),
        level: teamLevel(rows.map((row) => profiles.get(row.ownerId)?.institutionKind)),
        documents: Object.fromEntries(reviewKinds.map((kind) => [kind, of(kind)])) as Record<ReviewKind, ReturnType<typeof of>>,
      }];
    });
    const { shown, counts, all, options } = filterReviewFacts(facts, filters, { levels });
    const sorted = shown.map((fact) => ({ fact, name: fact.team.name, waitingSince: fact.withdrawn ? null : fact.documents[filters.kind].waitingSince })).sort(compareReviewRows);
    const slice = pageSlice(sorted.length, page, pageSize);
    return {
      rows: sorted.slice(slice.start, slice.end).map(({ fact, waitingSince }) => {
        const { team } = fact, { needed, accepted, waiting, again, missing, lastUploadAt } = fact.documents[filters.kind], every = fact.documents.all;
        return {
          id: team.id, name: team.name, code: team.code, trackName: trackName(team.track), members: fact.rows.length,
          documents: { needed, accepted, waiting, again, missing }, waitingSince, lastUploadAt, paid: fact.registration === "paid", registration: fact.registration, requests: fact.requests,
          state: reviewStateIn(fact, filters.kind), accepted: !fact.withdrawn && fact.registration === "paid" && every.needed > 0 && every.accepted === every.needed,
        };
      }),
      counts, all, options, total: sorted.length, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount,
    };
  },
});

/**
 * One team's documents for a reviewer, by the team's code: each current member with their three kinds (the file, where
 * it stands, the reason when asked again, and who decided), the team's own papers (its members' and its own withdrawal
 * statements, #589, and the captain's requests to remove a member, #672, with that member as `target`; where they
 * stand; staff decide on those on the Tech League page), its payment, and whether it is
 * "Diterima". `own` says the reviewer is in this team, whose documents another reviewer decides. `next` is the code of
 * the team whose document has waited longest after this one's, for "Tim berikutnya". Null for no such team this season.
 */
export const reviewTeam = query({
  args: t.Object({ code: t.String() }),
  handler: async (ctx, { code }) => {
    const access = await requirePermission(ctx, "league.documents.review");
    const { user } = access;
    const [team] = await ctx.db.select().from(leagueTeams).where(eq(leagueTeams.code, code.trim().toUpperCase())).limit(1);
    if (!team || team.season !== leagueSeason) return null;
    const [rows, stored, withdrawals, paid, waiting] = await Promise.all([
      membersOf(ctx, team.id),
      storedDocuments(ctx, team.id),
      ctx.db.select().from(leagueWithdrawals).where(eq(leagueWithdrawals.teamId, team.id)).orderBy(leagueWithdrawals.createdAt, leagueWithdrawals.creationTime),
      isRegistered(ctx, team),
      ctx.db.select().from(leagueDocuments).where(and(eq(leagueDocuments.season, leagueSeason), eq(leagueDocuments.review, "waiting")))
        .orderBy(leagueDocuments.checkedAt, leagueDocuments.creationTime).limit(200),
    ]);
    const names = new Map<string, string>();
    const nameOf = async (ownerId: string) => names.get(ownerId) ?? names.set(ownerId, await profileName(ctx, ownerId)).get(ownerId)!;
    const members = await Promise.all(rows.map(async (row) => ({
      id: row.id, ownerId: row.ownerId, name: await nameOf(row.ownerId), captain: row.ownerId === team.captainId, you: row.ownerId === user.id,
      // Staff open a member's page; a reviewer who is not staff cannot.
      memberPage: access.permissions.has("members.view") && Boolean((await ctx.db.select({ completedAt: memberProfiles.completedAt })
        .from(memberProfiles).where(eq(memberProfiles.ownerId, row.ownerId)).limit(1))[0]?.completedAt),
      documents: await Promise.all(rules.kinds.map(async (kind) => {
        const document = stored.find((entry) => entry.ownerId === row.ownerId && entry.kind === kind.key);
        return {
          kind: kind.key, label: kind.label,
          file: document ? {
            id: document.id, name: document.name, size: document.size, format: document.format, review: document.review ?? "waiting", reason: document.reason ?? null,
            uploadedAt: document.checkedAt ?? document.createdAt, reviewedAt: document.reviewedAt ?? null, reviewedBy: document.reviewedBy ? await nameOf(document.reviewedBy) : null,
          } : null,
        };
      })),
    })));
    const progress = documentProgress(members.map((member) => member.documents.map((item) => item.file?.review ?? null)));
    const next = waiting.find((row) => row.status === "stored" && row.teamId !== team.id);
    return {
      id: team.id, name: team.name, code: team.code, trackName: trackName(team.track), captainless: !team.captainId,
      withdrawnAt: team.withdrawnAt ?? null, paid, accepted: !team.withdrawnAt && paid && progress.complete, progress,
      state: reviewStateOf(progress, Boolean(team.withdrawnAt)), own: rows.some((row) => row.ownerId === user.id), members,
      papers: await Promise.all(withdrawals.filter((row) => row.state === "waiting" || row.state === "confirmed" || row.state === "refused").map(async (row) => ({
        id: row.id, kind: row.kind, state: row.state, member: await nameOf(row.ownerId), target: row.targetId ? await nameOf(row.targetId) : null,
        askedAt: row.checkedAt ?? row.createdAt, decidedAt: row.decidedAt ?? null, reason: row.reason ?? null,
      }))),
      next: next ? (await ctx.db.select({ code: leagueTeams.code }).from(leagueTeams).where(eq(leagueTeams.id, next.teamId)))[0]?.code ?? null : null,
    };
  },
});

/**
 * A reviewer's decision on one stored document: "Terima", or "Minta ulang" with a reason the team reads in Dokumen. An
 * accepted document is locked for the captain; asking again, also of an accepted one, lets them replace it. Deciding
 * the same again changes nothing. A reviewer never decides on their own team's documents. Every decision is logged.
 */
export const decide = mutation({
  args: t.Object({ documentId: t.String(), decision: t.Union([t.Literal("accepted"), t.Literal("again")]), reason: t.Optional(t.String()) }),
  handler: async (ctx, { documentId, decision, reason }) => {
    const { user } = await requirePermission(ctx, "league.documents.review");
    const [document] = await ctx.db.select().from(leagueDocuments).where(eq(leagueDocuments.id, documentId));
    const team = document && (await ctx.db.select().from(leagueTeams).where(eq(leagueTeams.id, document.teamId)))[0];
    if (!document || !team || document.status !== "stored") fail("NOT_FOUND", "Dokumen ini sudah diganti atau dihapus. Muat ulang antrean.");
    const own = await membershipOf(ctx, user.id, team.season);
    if (own?.teamId === team.id) fail("FORBIDDEN", "Dokumen timmu sendiri diperiksa pemeriksa lain.");
    const why = decision === "again" ? (reason ?? "").trim().replace(/\s+/g, " ") : null;
    if (decision === "again" && !why) fail("VALIDATION", "Tulis alasan supaya tim tahu apa yang perlu diperbaiki.");
    if (why && why.length > maxReasonLength) fail("VALIDATION", `Alasan maksimal ${maxReasonLength} karakter.`);
    if (document.review === decision && document.reason === why) return;
    await ctx.db.update(leagueDocuments).set({ review: decision, reason: why, reviewedBy: user.id, reviewedAt: Date.now() }).where(eq(leagueDocuments.id, documentId));
    await logAccess(ctx, { actorId: user.id, targetId: document.ownerId, change: "leagueDocumentReview", from: await documentLabel(ctx, document, team), to: why ? `again: ${why}` : "accepted" });
    await notifyDocuments(ctx, team.id);
  },
});

/**
 * "Terima semua": a reviewer accepts every waiting document of one member of a team at once (#681), each logged as
 * `decide` logs it. A document asked again stays as it is, since the captain has not replaced it yet. Returns how many
 * were accepted.
 */
export const acceptMember = mutation({
  args: t.Object({ teamId: t.String(), ownerId: t.String() }),
  handler: async (ctx, { teamId, ownerId }) => {
    const { user } = await requirePermission(ctx, "league.documents.review");
    const [team] = await ctx.db.select().from(leagueTeams).where(eq(leagueTeams.id, teamId));
    const member = team && await membershipOf(ctx, ownerId, team.season);
    if (!team || member?.teamId !== teamId) fail("NOT_FOUND", "Anggota ini sudah tidak ada di tim. Muat ulang halaman.");
    const own = await membershipOf(ctx, user.id, team.season);
    if (own?.teamId === team.id) fail("FORBIDDEN", "Dokumen timmu sendiri diperiksa pemeriksa lain.");
    const waiting = (await storedDocuments(ctx, teamId)).filter((row) => row.ownerId === ownerId && (row.review ?? "waiting") === "waiting");
    const now = Date.now();
    for (const document of waiting) {
      await ctx.db.update(leagueDocuments).set({ review: "accepted", reason: null, reviewedBy: user.id, reviewedAt: now }).where(eq(leagueDocuments.id, document.id));
      await logAccess(ctx, { actorId: user.id, targetId: ownerId, change: "leagueDocumentReview", from: await documentLabel(ctx, document, team), to: "accepted" });
    }
    if (waiting.length) await notifyDocuments(ctx, teamId);
    return waiting.length;
  },
});
