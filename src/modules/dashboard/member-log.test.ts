import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { account, giveRole } from "../../../test/accounts";
import { type ApiTest, apiTest } from "../../../test/api";
import { authUser } from "../../db/schema/auth";
import { leagueParticipants, leagueTeamMembers, leagueTeams } from "../../db/schema/league";
import { accessLog as log, memberProfiles } from "../../db/schema/members";
import { appreciations, assignments, assignmentSubmissions } from "../../db/schema/programs";
import type { AccessChange } from "../access/access-log";
import { seedRoles } from "../access/seed";
import { accessLog } from "./access-log";
import { member } from "./member";

// convex/dashboard.test.ts's member page and access log cases. Assignments, submissions and Apresiasi are written as
// rows, as #9 ports their functions; the log is seeded row by row. Convex's "logs every access change" case, which goes
// through the dashboard's own changes, comes with them.

const page = { numItems: 20, cursor: null };
let t: ApiTest;
const tests: ApiTest[] = [];
beforeEach(async () => {
  t = await apiTest({ APPRECIATION_ADMIN_EMAILS: "owner@example.com" });
  tests.push(t);
  await t.mutation(seedRoles, {});
});
afterAll(() => Promise.all(tests.map((each) => each.database.drop())));

const task = (title: string, fields: Partial<typeof assignments.$inferInsert> = {}) => ({
  title, slug: title.toLowerCase().replace(/\W+/g, "-"), description: "Kerjakan.", status: "published" as const, revision: 1, createdBy: "owner",
  createdAt: 1, updatedAt: Date.now(), dueAt: Date.now() + 48 * 3_600_000, ...fields,
});
const appreciationValues = {
  fullName: "Anggota Satu", memberType: "Member", campus: "IPB University", studyProgram: "", instagram: "anggota", achievement: "Juara 1 UI/UX",
  eventName: "Lomba", organizer: "Panitia", level: "Nasional", participation: "Individu", teamName: "", teamMembers: "", eventDate: "2026-08-10",
  story: "Cerita", documentationLinks: "https://example.com", publicationConsent: true,
};

describe("one member's page", () => {
  it("shows staff the profile, submissions, sent Apresiasi, reviews and last access change", async () => {
    const owner = await account(t, "owner@example.com", { name: "Pemilik" });
    const subject = await account(t, "member@example.com", { name: "Anggota Satu" });
    const fresh = await account(t, "fresh@example.com", { onboarded: false });
    const [landing, reviewed] = await t.run((tx) => tx.insert(assignments).values([task("Landing page"), task("Tugas mentor", { reviewers: [subject.id] })]).returning({ id: assignments.id }));
    const submittedAt = Date.now();
    await t.run(async (tx) => {
      await tx.insert(assignmentSubmissions).values({ assignmentId: landing!.id, ownerId: subject.id, answer: "Jawaban", revision: 1, submittedAt, score: 90, reviewedAt: submittedAt + 1, reviewedBy: owner.id });
      await tx.insert(appreciations).values([
        { ownerId: subject.id, ownerName: "Anggota Satu", ownerEmail: "member@example.com", clientId: "a", values: appreciationValues, status: "submitted", revision: 2, updatedAt: Date.now(), submittedAt: Date.now() },
        { ownerId: subject.id, ownerName: "Anggota Satu", ownerEmail: "member@example.com", clientId: "b", values: { ...appreciationValues, achievement: "Draft rahasia" }, status: "draft", revision: 0, updatedAt: Date.now() },
      ]);
      await tx.update(memberProfiles).set({ deactivatedAt: Date.now(), accessUpdatedBy: owner.id }).where(eq(memberProfiles.ownerId, subject.id));
    });

    await expect(subject.query(member, { ownerId: subject.id })).rejects.toThrow();
    expect(await owner.query(member, { ownerId: fresh.id })).toBeNull();
    expect(await owner.query(member, { ownerId: "missing" })).toBeNull();
    const detail = await owner.query(member, { ownerId: subject.id });
    expect(detail).toMatchObject({
      fullName: "Anggota Satu", email: "member@example.com", studyProgram: "Ilmu Komputer", role: "member", active: false, accessUpdatedBy: "Pemilik",
      institutionKind: null, revision: 4, discordRoleSync: { configured: false, problem: null },
      submissions: [{ assignmentId: landing!.id, title: "Landing page", score: 90, maxScore: 100, late: false, stale: false, revisionRequestedAt: null }],
      appreciations: [{ achievement: "Juara 1 UI/UX", status: "submitted", level: "Nasional" }],
      drafts: 1,
      reviewing: [{ id: reviewed!.id, title: "Tugas mentor" }],
    });
    expect(JSON.stringify(detail)).not.toContain("Draft rahasia");
  });

  it("names the last access change by the account when its author has no profile, else as staff", async () => {
    const owner = await account(t, "owner@example.com");
    const subject = await account(t, "member@example.com");
    await t.run((tx) => tx.insert(authUser).values({ id: "former", email: "former@example.com", name: "Mantan Pengurus", emailVerified: true, createdAt: new Date(), updatedAt: new Date() }));
    const by = (accessUpdatedBy: string) => t.run((tx) => tx.update(memberProfiles).set({ accessUpdatedBy }).where(eq(memberProfiles.ownerId, subject.id)));
    await by("former");
    expect(await owner.query(member, { ownerId: subject.id })).toMatchObject({ accessUpdatedBy: "Mantan Pengurus" });
    await by("deleted-account");
    expect(await owner.query(member, { ownerId: subject.id })).toMatchObject({ accessUpdatedBy: "Pengurus" });
  });
});

describe("the access log", () => {
  it("is for its key's holders, newest first, for everyone or one member, by area, a page at a time", async () => {
    const owner = await account(t, "owner@example.com", { name: "Pemilik" });
    const admin = await account(t, "admin@example.com", { name: "Admin Satu" });
    const subject = await account(t, "member@example.com", { name: "Rania Putri" });
    await giveRole(t, owner, admin.id, "admin");
    const [mentoring] = await t.run((tx) => tx.insert(assignments).values(task("Tugas mentor")).returning({ id: assignments.id }));
    // Rows written after the role grant above, which logged one itself.
    const entries: [AccessChange, string, string, string, string, string | null][] = [
      ["active", "active", "deactivated", admin.id, subject.id, null],
      ["active", "deactivated", "active", admin.id, subject.id, null],
      ["memberType", "member", "core:Technical", admin.id, subject.id, null],
      ["assignmentReviewer", "off", "on", admin.id, subject.id, mentoring!.id],
      ["assignmentReviewer", "on", "off", admin.id, subject.id, mentoring!.id],
      ["deleted", "member", "deleted", owner.id, "gone", null],
    ];
    await t.run((tx) => tx.insert(log).values(entries.map(([change, from, to, actorId, targetId, assignmentId], index) => ({
      at: Date.now() + 10 + index, change, from, to, actorId, targetId, assignmentId,
    }))));

    await expect(admin.query(accessLog, { paginationOpts: page })).rejects.toThrow("“Lihat riwayat akses”");
    const all = await owner.query(accessLog, { paginationOpts: page });
    expect(all.page.map(({ change, from, to, actor, target }) => [change, from, to, actor, target])).toEqual([
      ["deleted", "member", "deleted", "Pemilik", null],
      ["assignmentReviewer", "on", "off", "Admin Satu", "Rania Putri"],
      ["assignmentReviewer", "off", "on", "Admin Satu", "Rania Putri"],
      ["memberType", "member", "core:Technical", "Admin Satu", "Rania Putri"],
      ["active", "deactivated", "active", "Admin Satu", "Rania Putri"],
      ["active", "active", "deactivated", "Admin Satu", "Rania Putri"],
      ["roleAssigned", "", "Admin", "Pemilik", "Admin Satu"],
    ]);
    expect(all.page[1]!.assignment).toEqual({ id: mentoring!.id, slug: "tugas-mentor", title: "Tugas mentor" });
    const mine = await owner.query(accessLog, { ownerId: subject.id, paginationOpts: { numItems: 3, cursor: null } });
    expect(mine.page.map((entry) => entry.change)).toEqual(["assignmentReviewer", "assignmentReviewer", "memberType"]);
    expect(mine.isDone).toBe(false);
    const area = (name: "access" | "members" | "programs" | "league", numItems = 20, cursor: string | null = null) => owner.query(accessLog, { area: name, paginationOpts: { numItems, cursor } });
    expect((await area("access")).page.map((entry) => entry.change)).toEqual(["assignmentReviewer", "assignmentReviewer", "roleAssigned"]);
    expect((await area("members")).page.map((entry) => entry.change)).toEqual(["deleted", "memberType", "active", "active"]);
    expect((await area("programs")).page).toEqual([]);
    const first = await area("members", 2);
    expect(first.page.map((entry) => entry.change)).toEqual(["deleted", "memberType"]);
    const rest = await area("members", 2, first.continueCursor);
    expect(rest.page.map((entry) => entry.change)).toEqual(["active", "active"]);
    expect((await owner.query(accessLog, { area: "all", paginationOpts: page })).page).toHaveLength(all.page.length);
    // An assignment deleted later keeps its log rows, without a title.
    await t.run((tx) => tx.delete(assignments).where(eq(assignments.id, mentoring!.id)));
    expect((await owner.query(accessLog, { ownerId: subject.id, paginationOpts: page })).page[0]!.assignment).toEqual({ id: mentoring!.id, slug: null, title: null });
  });

  it("says whether a log row's target is a member, and the team of a participant who is not one (gdgoc-web#818)", async () => {
    const owner = await account(t, "owner@example.com", { name: "Pemilik" });
    const subject = await account(t, "member@example.com", { name: "Rania Putri" });
    const unfinished = await account(t, "unfinished@example.com", { name: "Belum Selesai", onboarded: false });
    const now = Date.now(), at = new Date();
    await t.run(async (tx) => {
      // Tech League participants without a member profile: one on a team, one on none.
      await tx.insert(authUser).values([["seated", "Bima Peserta"], ["teamless", "Sari Peserta"]].map(([id, name]) => ({ id: id!, name: name!, email: `${id}@example.com`, emailVerified: true, createdAt: at, updatedAt: at })));
      await tx.insert(leagueParticipants).values([["seated", "Bima Peserta"], ["teamless", "Sari Peserta"], [subject.id, "Rania Putri"]].map(([ownerId, fullName]) => ({
        ownerId: ownerId!, season: leagueSeason, fullName: fullName!, institutionKind: "school" as const, campus: "SMA Contoh", studyProgram: "IPA", completedAt: now, updatedAt: now,
      })));
      const [team] = await tx.insert(leagueTeams).values({ season: leagueSeason, name: "Tim Contoh", track: "software", code: "CONTOH", inviteToken: "invite", captainId: "seated", createdBy: "seated", createdAt: now, updatedAt: now }).returning();
      // A member on a team stays a member: their row links to the member page.
      await tx.insert(leagueTeamMembers).values(["seated", subject.id].map((ownerId) => ({ teamId: team!.id, season: leagueSeason, ownerId, joinedAt: now })));
      await tx.insert(log).values(([[subject.id, 1], ["seated", 2], ["teamless", 3], [unfinished.id, 4], ["", 5]] as const).map(([targetId, at]) => ({
        at, actorId: owner.id, targetId, change: "viewAsStarted" as const, from: "15", to: "Cek", detail: "user",
      })));
    });
    const { page: rows } = await owner.query(accessLog, { paginationOpts: page });
    expect(rows.map(({ targetId, target, targetMember, targetTeamCode }) => [targetId, target, targetMember, targetTeamCode])).toEqual([
      ["", null, false, null],
      [unfinished.id, "Belum Selesai", false, null],
      ["teamless", "Sari Peserta", false, null],
      ["seated", "Bima Peserta", false, "CONTOH"],
      [subject.id, "Rania Putri", true, null],
    ]);
  });
});
