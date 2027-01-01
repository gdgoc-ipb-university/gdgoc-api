import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { count, eq, getTableColumns, getTableName, is, sql } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { type Account, account, giveRole, takeRole } from "../../../test/accounts";
import { type ApiTest, apiTest } from "../../../test/api";
import * as schema from "../../db/schema";
import { authAccount, authUser } from "../../db/schema/auth";
import { gameBests, gamePlayers, gameRuns } from "../../db/schema/bogor-run";
import { discordLinks, discordLinkTries, discordRoleRemovals } from "../../db/schema/discord";
import { gogoDmConversations, gogoDmMessages, gogoDmReads } from "../../db/schema/gogo";
import { leagueDocuments, leagueParticipants, leagueTeamMembers, leagueTeams, leagueWithdrawals } from "../../db/schema/league";
import { accessLog as log, accountDeletions, memberCards, memberProfiles, roles } from "../../db/schema/members";
import {
  appreciationReviews, appreciations, assignments, assignmentSubmissions, checkIns, cohortMentors, enrolments, flagAttempts,
  flagBoardRanks, flagSolves, flagTutorialOpens, gatherings, submissionFiles, submissionReviews, techSupportRequests,
} from "../../db/schema/programs";
import { seedRoles } from "../access/seed";
import { updateProfile } from "../members/members";
import { accessLog } from "./access-log";
import { deleteAccount } from "./delete-account";
import { correctProfile, setActive, setMemberType } from "./manage";
import { viewer } from "./members";

// convex/dashboard.test.ts's deletion cases, and #8's check that deletion removes the same rows as Convex's: every table
// with an owner column, read from the Drizzle schema, holds a row of the deleted member before and none after, unless
// listed in `kept` with the reason Convex kept it.

const page = { numItems: 20, cursor: null };
const discord = {
  DISCORD_CLIENT_ID: "client", DISCORD_CLIENT_SECRET: "secret", DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: "123456789012345678",
  DISCORD_ROLE_IDS: "member=223456789012345678",
};
let t: ApiTest;
const tests: ApiTest[] = [];
beforeEach(async () => {
  t = await apiTest({ APPRECIATION_ADMIN_EMAILS: "owner@example.com,second-owner@example.com", ...discord }, { queue: true });
  tests.push(t);
  await t.mutation(seedRoles, {});
});
afterAll(() => Promise.all(tests.map((each) => each.database.drop())));

it("invalidates both Bogor Run boards on deactivation, reactivation and deletion, not no-ops", async () => {
  const owner = await account(t, "owner@example.com");
  const runner = await account(t, "runner@example.com", { name: "Pelari" });
  const ownerId = runner.id;
  await t.run((db) => db.insert(gameBests).values(["all", "2026-12-07"].map((period) => ({
    period, ownerId, score: 10, name: "Pelari", achievedAt: 1, hidden: false,
  }))));
  const notices: unknown[] = [];
  const drained = Promise.withResolvers<void>();
  const listener = await t.database.db.$client.listen("live", (body) => {
    if (body === "end-of-test") return drained.resolve();
    const notice = JSON.parse(body);
    if (notice.topic === "board:run") notices.push(notice);
  });
  try {
    for (const active of [false, false, true]) await owner.mutation(setActive, { ownerId, active });
    await owner.mutation(deleteAccount, { ownerId, confirmName: "Pelari" });
    await t.run((db) => db.execute(sql`select pg_notify('live', 'end-of-test')`));
    await drained.promise;
    const board = { topic: "board:run", queries: ["bogorRun.leaderboard", "bogorRun.board"] };
    expect(notices).toEqual([board, board, board]);
  } finally {
    await listener.unlisten();
  }
});

const ownerTables = Object.values(schema).flatMap((table: unknown) => {
  if (!is(table, PgTable)) return [];
  const ownerColumn = getTableColumns(table).ownerId;
  return ownerColumn ? [{ table, ownerColumn }] : [];
});
/** Rows Convex's deleteAccount left, and why. */
const kept: Record<string, string> = {
  league_withdrawals: "withdrawal statements stay for staff's records of a registered team (gdgoc-web#589)",
  flag_board_ranks: "the stored Challenge board drops the member at the rebuild deletion asks for",
};
const ownedRows = (ownerId: string) => t.run(async (tx) => Object.fromEntries(await Promise.all(ownerTables.map(async ({ table, ownerColumn }) => {
  const [row] = await tx.select({ n: count() }).from(table).where(eq(ownerColumn, ownerId));
  return [getTableName(table), row!.n] as const;
}))));

const appreciationValues = {
  fullName: "Anggota", memberType: "Member", campus: "IPB", studyProgram: "", instagram: "anggota", achievement: "Juara", eventName: "Lomba",
  organizer: "Panitia", level: "Nasional", participation: "Individu", teamName: "", teamMembers: "", eventDate: "2026-08-10", story: "Cerita",
  documentationLinks: "https://example.com", publicationConsent: true,
};

/** One row in every table with an owner column, and the rows that hang off them, for one account. */
async function belongings(who: Account, email: string, teamId: string) {
  const ownerId = who.id, now = Date.now();
  await t.run(async (tx) => {
    const [appreciation] = await tx.insert(appreciations).values({ ownerId, ownerName: "Anggota", ownerEmail: email, clientId: ownerId, values: appreciationValues, status: "submitted", revision: 2, updatedAt: now, submittedAt: now }).returning();
    await tx.insert(appreciationReviews).values({ appreciationId: appreciation!.id, reviewerId: "owner", status: "reviewing", note: "", postUrl: "", createdAt: now });
    const [submission] = await tx.insert(assignmentSubmissions).values({ assignmentId: "task", ownerId, answer: "Jawaban", revision: 1, submittedAt: now }).returning();
    await tx.insert(submissionReviews).values({ submissionId: submission!.id, assignmentId: "task", reviewerId: "owner", feedback: "", createdAt: now });
    await tx.insert(submissionFiles).values(["laporan.pdf", "draft.pdf"].map((name) => ({ assignmentId: "task", ownerId, storageId: `${ownerId}/${name}`, name, contentType: "application/pdf", size: 10, createdAt: now })));
    await tx.insert(gameRuns).values({ ownerId, nonce: ownerId, seed: 1, issuedAt: 1, endTick: 1, score: 10, week: "2026-W41", submittedAt: now });
    await tx.insert(gameBests).values({ ownerId, period: "all", score: 10, name: "Anggota", achievedAt: now, hidden: false });
    await tx.insert(gamePlayers).values({ ownerId });
    await tx.insert(discordLinks).values({ ownerId, discordId: email === "member@example.com" ? "100000000000000001" : "100000000000000002", linkedAt: now, joinStatus: "joined", attempts: 0 });
    const [dm] = await tx.insert(gogoDmConversations).values({ discordId: email === "member@example.com" ? "100000000000000001" : "100000000000000002", name: "Anggota", username: "anggota", lastMessageAt: now, version: 1 }).returning();
    await tx.insert(gogoDmMessages).values({ conversationId: dm!.id, author: "person", text: `Halo dari ${email}`, attachments: [], sentAt: now, version: 1 });
    await tx.insert(gogoDmReads).values({ conversationId: dm!.id, ownerId, readAt: now });
    await tx.insert(discordLinkTries).values({ ownerId, tokens: 4, tokensAt: now });
    await tx.insert(leagueParticipants).values({ ownerId, season: leagueSeason, fullName: "Anggota", institutionKind: "campus", campus: "IPB", studyProgram: "Ilmu Komputer", completedAt: now, updatedAt: now });
    await tx.insert(leagueDocuments).values({ teamId, season: leagueSeason, ownerId, kind: "ktm", format: "pdf", key: `league/${ownerId}.pdf`, name: "ktm.pdf", type: "application/pdf", size: 10, status: "stored", review: "waiting", createdBy: ownerId, createdAt: now });
    await tx.insert(leagueWithdrawals).values({ teamId, season: leagueSeason, ownerId, kind: "member", key: `withdrawal/${ownerId}.pdf`, name: "surat.pdf", size: 10, state: "waiting", createdAt: now });
    await tx.insert(memberCards).values({ ownerId, period: "2026", number: `2026-${ownerId}`, token: `card-${ownerId}`, issuedAt: now });
    await tx.insert(flagSolves).values({ assignmentId: "flag", ownerId, points: 100, place: 1, solvedAt: now });
    await tx.insert(flagAttempts).values({ assignmentId: "flag", ownerId, wrong: 1, lastWrongAt: now, tokens: 3, tokensAt: now });
    await tx.insert(flagTutorialOpens).values({ assignmentId: "flag", ownerId, openedAt: now });
    await tx.insert(flagBoardRanks).values({ ownerId, rank: 1, name: "Anggota", points: 100, tasks: 1, firstBloods: 1, reachedAt: now });
    // Claimed by the account, and one still waiting for its email.
    await tx.insert(enrolments).values([ownerId, null].map((owner, index) => ({ cohortId: `cohort-${index}`, email, name: "Anggota", role: "peserta", ownerId: owner, claimedAt: owner ? now : null, status: "active" as const, importedAt: now, importedBy: "owner" })));
    await tx.insert(cohortMentors).values({ cohortId: "cohort-0", ownerId, role: "mentor", addedBy: "owner", addedAt: now });
    await tx.insert(checkIns).values({ gatheringId: "gathering", ownerId, checkedInAt: now, checkedInBy: "owner", method: "scan", outsideAudience: false });
    await tx.insert(techSupportRequests).values({ ownerId, competition: "Lomba", competitionUrl: "https://example.com", deadline: "2026-12-31", participation: "solo", helpKinds: ["code"], progress: "awal", status: "new", submittedAt: now, updatedAt: now });
    await tx.insert(authAccount).values({ id: `google-${ownerId}`, accountId: ownerId, providerId: "google", userId: ownerId, createdAt: new Date(), updatedAt: new Date() });
    await tx.update(memberProfiles).set({ photoStorageId: `photos/${ownerId}.webp`, photoUploadedAt: now }).where(eq(memberProfiles.ownerId, ownerId));
  });
}

describe("deleting an account", () => {
  it("lets owners delete a member's account and everything tied to it, keeping only a count", async () => {
    const owner = await account(t, "owner@example.com", { name: "Pemilik" });
    const second = await account(t, "second-owner@example.com", { name: "Pemilik Dua" });
    const admin = await account(t, "admin@example.com", { name: "Admin" });
    const member = await account(t, "member@example.com", { name: "Anggota Hapus" });
    const keeper = await account(t, "keeper@example.com", { name: "Anggota Lain" });
    await giveRole(t, owner, admin.id, "admin");
    await giveRole(t, owner, member.id, "appreciationReviewer");
    await giveRole(t, owner, keeper.id, "appreciationReviewer");
    const now = Date.now();
    const team = (name: string, season: string, fields: Partial<typeof leagueTeams.$inferInsert> = {}) => ({
      season, name, track: "software" as const, code: name.toUpperCase(), inviteToken: name, captainId: member.id, createdBy: member.id, createdAt: now, updatedAt: now, ...fields,
    });
    // The member captains a team with the keeper, and alone an old unregistered one and an old registered one.
    const [shared, alone, registered] = await t.run((tx) => tx.insert(leagueTeams).values([
      team("bersama", leagueSeason), team("sendiri", "2025"), team("terdaftar", "2024", { registration: { paid: true, importedAt: 1, importedBy: "owner" } }),
    ]).returning());
    await t.run(async (tx) => {
      await tx.insert(leagueTeamMembers).values([
        { teamId: shared!.id, season: leagueSeason, ownerId: member.id, joinedAt: 1 }, { teamId: shared!.id, season: leagueSeason, ownerId: keeper.id, joinedAt: 2 },
        { teamId: alone!.id, season: "2025", ownerId: member.id, joinedAt: 1 }, { teamId: registered!.id, season: "2024", ownerId: member.id, joinedAt: 1 },
      ]);
      await tx.insert(assignments).values({ title: "Tugas mentor", slug: "tugas-mentor", description: "Nilai.", status: "published", revision: 1, createdBy: owner.id, createdAt: 1, updatedAt: 1, reviewers: [member.id, keeper.id] });
      await tx.insert(gatherings).values({ title: "Kumpul", startsAt: now, endsAt: now + 1, venue: "Javano", audience: ["member"], status: "draft", helpers: [member.id, keeper.id], createdBy: owner.id, createdAt: 1, updatedAt: 1 });
    });
    await belongings(member, "member@example.com", shared!.id);
    await belongings(keeper, "keeper@example.com", shared!.id);
    const before = await ownedRows(member.id);
    const keeperBefore = await ownedRows(keeper.id);
    // Every owner table is seeded, so a new one fails here until it is deleted or kept with a reason.
    expect(Object.entries(before).filter(([, n]) => n === 0).map(([name]) => name)).toEqual([]);

    await expect(admin.mutation(deleteAccount, { ownerId: member.id, confirmName: "Anggota Hapus" })).rejects.toThrow("“Hapus akun”");
    await expect(owner.mutation(deleteAccount, { ownerId: owner.id, confirmName: "Pemilik" })).rejects.toThrow("akunmu sendiri");
    await expect(owner.mutation(deleteAccount, { ownerId: second.id, confirmName: "Pemilik Dua" })).rejects.toThrow("Akun pemilik diatur lewat konfigurasi server");
    await expect(owner.mutation(deleteAccount, { ownerId: member.id, confirmName: "anggota" })).rejects.toThrow("Ketik nama");
    expect(await owner.mutation(deleteAccount, { ownerId: member.id, confirmName: " Anggota Hapus " })).toEqual({
      appreciations: 1, appreciationReviews: 1, submissions: 1, submissionReviews: 1, files: 2, gameRuns: 1, gameBests: 1, reviewerGrants: 1,
      sessions: 1, accounts: 1, enrolments: 2, mentorGrants: 1, cards: 1, checkIns: 1, helperGrants: 1, techSupportRequests: 1, photos: 1,
      leagueTeams: 3, flagSolves: 1, flagAttempts: 1, tutorialOpens: 1, discordLinks: 1, leagueParticipants: 1, roleAssignments: 1,
    });
    // The conversation goes with its messages; the keeper's stays.
    expect(await t.run((tx) => tx.select({ discordId: gogoDmConversations.discordId }).from(gogoDmConversations))).toEqual([{ discordId: "100000000000000002" }]);
    expect(await t.run((tx) => tx.select({ text: gogoDmMessages.text }).from(gogoDmMessages))).toEqual([{ text: "Halo dari keeper@example.com" }]);

    expect(await ownedRows(member.id)).toEqual(Object.fromEntries(Object.keys(before).map((name) => [name, name in kept ? before[name] : 0])));
    expect(await ownedRows(keeper.id)).toEqual(keeperBefore);
    const left = await t.run(async (tx) => ({
      reviews: (await tx.select().from(submissionReviews)).length, appreciationReviews: (await tx.select().from(appreciationReviews)).length,
      reviewers: (await tx.select({ reviewers: assignments.reviewers }).from(assignments))[0]!.reviewers,
      helpers: (await tx.select({ helpers: gatherings.helpers }).from(gatherings))[0]!.helpers,
      unclaimed: (await tx.select().from(enrolments).where(eq(enrolments.email, "member@example.com"))).length,
      users: await tx.select().from(authUser).where(eq(authUser.id, member.id)),
      accounts: await tx.select().from(authAccount).where(eq(authAccount.userId, member.id)),
      teams: Object.fromEntries((await tx.select().from(leagueTeams)).map((row) => [row.name, row.captainId])),
      removals: await tx.select().from(discordRoleRemovals),
      deletions: await tx.select().from(accountDeletions),
      entry: (await tx.select().from(log).where(eq(log.change, "deleted")))[0],
    }));
    expect(left).toMatchObject({ reviews: 1, appreciationReviews: 1, reviewers: [keeper.id], helpers: [keeper.id], unclaimed: 0, users: [], accounts: [] });
    // The captaincy passes to the keeper; the lone unregistered team goes; the registered one stays, flagged without a captain.
    expect(left.teams).toEqual({ bersama: keeper.id, terdaftar: null });
    expect(left.deletions).toHaveLength(1);
    expect(left.deletions[0]).toMatchObject({ deletedBy: owner.id });
    expect(JSON.stringify(left.deletions)).not.toContain("member@example.com");
    expect(left.entry).toMatchObject({ actorId: owner.id, targetId: member.id, from: "member", to: "deleted" });

    // Files, Discord roles and the board follow by jobs once the deletion commits.
    expect(await t.sent("assignments.purgeFiles")).toMatchObject([{ keys: [`${member.id}/laporan.pdf`, `${member.id}/draft.pdf`] }]);
    expect(await t.sent("leagueDocuments.purge")).toMatchObject([{ keys: [`league/${member.id}.pdf`] }]);
    expect(await t.sent("photos.purge")).toMatchObject([{ keys: [`photos/${member.id}.webp`] }]);
    expect(await t.sent("discordRoles.removeRoles")).toMatchObject([{ removalId: left.removals[0]!.id, attempt: 0 }]);
    expect(await t.sent("flags.rebuildBoard")).toHaveLength(1);
    expect((await t.sent("discordRoles.syncOwner")).map((job) => job.ownerId)).toEqual([member.id, member.id, member.id]);

    // The account can no longer sign in, and a second try finds no one.
    expect(await member.query(viewer, {})).toBeNull();
    await expect(owner.mutation(deleteAccount, { ownerId: member.id, confirmName: "Anggota Hapus" })).rejects.toThrow("tidak ditemukan");
  });

  it("lets only owners delete an account that manages access, logged as an admin's", async () => {
    const owner = await account(t, "owner@example.com");
    const deleter = await account(t, "deleter@example.com");
    const admin = await account(t, "admin@example.com", { name: "Admin Pergi" });
    await giveRole(t, owner, admin.id, "admin");
    await t.run((tx) => tx.insert(roles).values({ id: "penghapus", name: "Penghapus", description: "", permissions: ["members.delete"], updatedAt: 1, updatedBy: "" }));
    await t.run((tx) => tx.insert(schema.roleAssignments).values({ ownerId: deleter.id, roleId: "penghapus", assignedBy: owner.id, assignedAt: 1 }));
    await expect(deleter.mutation(deleteAccount, { ownerId: admin.id, confirmName: "Admin Pergi" })).rejects.toThrow("Hanya pemilik yang bisa mengelola akun yang mengatur akses");
    await owner.mutation(deleteAccount, { ownerId: admin.id, confirmName: "Admin Pergi" });
    const [entry] = await t.run((tx) => tx.select().from(log).where(eq(log.change, "deleted")));
    expect(entry).toMatchObject({ from: "admin", to: "deleted" });
    // Without Discord there is no role to take off.
    expect(await t.sent("discordRoles.removeRoles")).toEqual([]);
  });

  it("logs every access change for owners, with the value before and after, and skips no-ops", async () => {
    const owner = await account(t, "owner@example.com", { name: "Pemilik" });
    const admin = await account(t, "admin@example.com", { name: "Admin Satu" });
    const member = await account(t, "member@example.com", { name: "Rania Putri" });
    const leaver = await account(t, "leaver@example.com", { name: "Akan Pergi" });
    await giveRole(t, owner, admin.id, "admin");
    await giveRole(t, owner, admin.id, "admin"); // already given: not logged
    await giveRole(t, owner, member.id, "appreciationReviewer");
    await admin.mutation(setActive, { ownerId: member.id, active: false });
    await admin.mutation(setActive, { ownerId: member.id, active: true });
    await admin.mutation(setMemberType, { ownerId: member.id, memberType: "core", division: "Technical" });
    await admin.mutation(setMemberType, { ownerId: member.id, memberType: "core", division: "Technical" }); // unchanged
    await takeRole(t, owner, admin.id, "admin");
    await owner.mutation(deleteAccount, { ownerId: leaver.id, confirmName: "Akan Pergi" });

    await expect(admin.query(accessLog, { paginationOpts: page })).rejects.toThrow("“Lihat riwayat akses”");
    await expect(member.query(accessLog, { ownerId: member.id, paginationOpts: page })).rejects.toThrow("“Lihat riwayat akses”");
    const all = await owner.query(accessLog, { paginationOpts: page });
    expect(all.page.map(({ change, from, to, actor, target }) => [change, from, to, actor, target])).toEqual([
      ["deleted", "member", "deleted", "Pemilik", null],
      ["roleRemoved", "Admin", "", "Pemilik", "Admin Satu"],
      ["memberType", "member", "core:Technical", "Admin Satu", "Rania Putri"],
      ["active", "deactivated", "active", "Admin Satu", "Rania Putri"],
      ["active", "active", "deactivated", "Admin Satu", "Rania Putri"],
      ["roleAssigned", "", "Peninjau Apresiasi", "Pemilik", "Rania Putri"],
      ["roleAssigned", "", "Admin", "Pemilik", "Admin Satu"],
    ]);
  });

  it("leaves nothing personal behind of a corrected profile", async () => {
    const owner = await account(t, "owner@example.com", { name: "Pemilik" });
    const admin = await account(t, "admin@example.com", { name: "Admin Satu" });
    const member = await account(t, "member@example.com", { name: "Rania" });
    await giveRole(t, owner, admin.id, "admin");
    const values = { fullName: "Rania Putri", institutionKind: "campus" as const, campus: "IPB University", studyProgram: "Ilmu Komputer", instagram: "rania" };
    await member.mutation(updateProfile, { revision: 4, values });
    await admin.mutation(correctProfile, { ownerId: member.id, revision: 5, values: { ...values, instagram: "rania.putri" } });
    await owner.mutation(deleteAccount, { ownerId: member.id, confirmName: "Rania Putri" });
    // The profile with its Instagram time is gone; the correction's log row keeps the account ID and field names only.
    expect(await t.run((tx) => tx.select().from(memberProfiles).where(eq(memberProfiles.ownerId, member.id)))).toEqual([]);
    const [row] = await t.run((tx) => tx.select().from(log).where(eq(log.change, "profile")));
    expect(row).toMatchObject({ targetId: member.id, from: "instagram", to: "instagram" });
    const [entry] = (await owner.query(accessLog, { ownerId: member.id, paginationOpts: page })).page.filter((item) => item.change === "profile");
    expect(entry).toMatchObject({ actor: "Admin Satu", target: null });
  });
});
