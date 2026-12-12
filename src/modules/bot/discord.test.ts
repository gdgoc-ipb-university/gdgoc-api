import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import { leagueSeason, type LeagueTrack } from "../../../packages/shared/src/lib/league-team";
import { testConfig } from "../../../test/config";
import { testDatabase } from "../../../test/db";
import { createApp } from "../../app";
import { authAccount, authUser } from "../../db/schema/auth";
import { botRequests, discordLinks } from "../../db/schema/discord";
import { leagueTeamMembers, leagueTeams } from "../../db/schema/league";
import { memberProfiles } from "../../db/schema/members";
import { assignments, assignmentSubmissions, cohorts, enrolments, flagSolves } from "../../db/schema/programs";

const key = "bot-key-0123456789abcdef";
let database: Awaited<ReturnType<typeof testDatabase>>;
beforeAll(async () => { database = await testDatabase(); });
afterAll(async () => { await database.drop(); });
afterEach(async () => {
  for (const table of [botRequests, discordLinks, authAccount, authUser, memberProfiles, leagueTeamMembers, leagueTeams, assignments, assignmentSubmissions, cohorts, enrolments, flagSolves]) {
    await database.db.delete(table);
  }
});
function setup() {
  const { db } = database;
  const config = testConfig({ SITE_URL: "https://staging.example", BOT_READ_KEY: key, APPRECIATION_ADMIN_EMAILS: "owner@example.com" });
  return { db, app: createApp({ config, db }) };
}
type T = ReturnType<typeof setup>;

function get(t: T, path: string, authorization: string | null = `Bearer ${key}`) {
  return t.app.handle(new Request("http://localhost" + path, { headers: authorization === null ? {} : { Authorization: authorization } }));
}

type Options = { member?: boolean; onboarded?: boolean; deactivated?: boolean; discordId?: string };
/** An account with a verified email, linked to `discordId` when given: an onboarded member unless `member: false`. */
async function account(t: T, email: string, { member = true, onboarded = true, deactivated = false, discordId }: Options = {}) {
  const ownerId = email.split("@")[0];
  await t.db.insert(authUser).values({ id: ownerId, name: ownerId, email, emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
  await t.db.transaction(async (db) => {
    if (member) await db.insert(memberProfiles).values({
      ownerId, fullName: `Nama ${email.split("@")[0]}`, campus: "IPB University", studyProgram: "Ilmu Komputer", nextStep: onboarded ? 6 : 3, revision: 1, updatedAt: Date.now(), memberType: "member",
      ...(onboarded ? { completedAt: Date.now() } : {}), ...(deactivated ? { deactivatedAt: Date.now() } : {}),
    });
    if (discordId) {
      await db.insert(authAccount).values({ id: `da-${ownerId}`, userId: ownerId, accountId: discordId, providerId: "discord", createdAt: new Date(), updatedAt: new Date() });
      await db.insert(discordLinks).values({ ownerId, discordId, username: `user${discordId}`, linkedAt: Date.now(), joinStatus: "joined", attempts: 1 });
    }
  });
  return ownerId;
}

/** A team of this season (or `season`) with these accounts in it. */
function team(t: T, track: LeagueTrack, owners: string[], { season = leagueSeason as string, withdrawn = false } = {}) {
  return t.db.transaction(async (db) => {
    const teamId = await db.insert(leagueTeams).values({
      season, name: `Tim ${track}`, track, code: "ABCDEF", inviteToken: "GHJKMN", captainId: owners[0], createdBy: owners[0], createdAt: Date.now(), updatedAt: Date.now(),
      ...(withdrawn ? { withdrawnAt: Date.now() } : {}),
    }).returning().then(([row]) => row.id);
    for (const ownerId of owners) await db.insert(leagueTeamMembers).values({ teamId, season, ownerId, joinedAt: Date.now() });
    return teamId;
  });
}

const ids = { member: "111111111111111111", participant: "222222222222222222", nobody: "333333333333333333", deactivated: "444444444444444444", forming: "555555555555555555" };
const notLinked = { linked: false, member: false, league: null };

describe("GET /bot/v1/discord/<id>/status", () => {
  async function world() {
    const t = setup();
    const member = await account(t, "anggota@example.com", { discordId: ids.member });
    const participant = await account(t, "peserta@example.com", { member: false, discordId: ids.participant });
    await team(t, "uiux", [participant]);
    return { t, member, participant };
  }
  const status = async (t: T, discordId: string) => {
    const response = await get(t, `/bot/v1/discord/${discordId}/status`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = JSON.parse(await response.text());
    expect(Object.keys(body).sort()).toEqual(["serverTime", "status"]);
    return body.status;
  };

  it("withholds status and private progress after a missed unlink or relink, before reconciliation", async () => {
    const { t, member } = await world();
    const hidden = async () => {
      expect(await status(t, ids.member)).toEqual(notLinked);
      const response = await get(t, `/bot/v1/discord/${ids.member}/member`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ member: null });
    };
    await t.db.update(authAccount).set({ accountId: ids.nobody }).where(eq(authAccount.userId, member));
    await hidden();
    await t.db.delete(authAccount).where(eq(authAccount.userId, member));
    await hidden();
  });

  it("says a linked member is a member, with no team", async () => {
    const { t } = await world();
    expect(await status(t, ids.member)).toEqual({ linked: true, member: true, league: null });
  });

  it("gives a linked participant who isn't a member their team's category this season, and nothing else", async () => {
    const { t } = await world();
    expect(await status(t, ids.participant)).toEqual({ linked: true, member: false, league: { category: "uiux", categoryName: "UI/UX Design" } });
  });

  it("gives a member in a team both", async () => {
    const { t, member } = await world();
    await team(t, "software", [member]);
    expect(await status(t, ids.member)).toEqual({ linked: true, member: true, league: { category: "software", categoryName: "Software Development" } });
  });

  it("counts a linked account that hasn't finished onboarding as no member", async () => {
    const t = setup();
    await account(t, "baru@example.com", { onboarded: false, discordId: ids.forming });
    expect(await status(t, ids.forming)).toEqual({ linked: true, member: false, league: null });
  });

  it("leaves out a withdrawn team and a team of another season", async () => {
    const { t, member, participant } = await world();
    await team(t, "business", [member], { season: "2025/26" });
    expect(await status(t, ids.member)).toEqual({ linked: true, member: true, league: null });
    const [row] = await t.db.select().from(leagueTeamMembers).where(and(eq(leagueTeamMembers.ownerId, participant), eq(leagueTeamMembers.season, leagueSeason)));
    await t.db.update(leagueTeams).set({ withdrawnAt: Date.now() }).where(eq(leagueTeams.id, row.teamId));
    expect(await status(t, ids.participant)).toEqual({ linked: true, member: false, league: null });
  });

  it("answers the same for an unlinked ID, a deactivated account and a deleted one", async () => {
    const { t, participant } = await world();
    await account(t, "nonaktif@example.com", { deactivated: true, discordId: ids.deactivated });
    expect(await status(t, ids.nobody)).toEqual(notLinked);
    expect(await status(t, ids.deactivated)).toEqual(notLinked);
    // The account gone while its link row lingers: still nothing.
    await t.db.delete(authUser).where(eq(authUser.id, participant));
    expect(await status(t, ids.participant)).toEqual(notLinked);
  });

  it("refuses an ID that isn't a Discord ID, and needs the key", async () => {
    const { t } = await world();
    for (const bad of ["123", "abc", `${ids.member}0000`, "%20"]) {
      const response = await get(t, `/bot/v1/discord/${bad}/status`);
      expect(response.status).toBe(400);
      expect(JSON.parse(await response.text())).toEqual({ error: "bad_request", message: "discordId must be a Discord user ID" });
    }
    expect((await get(t, `/bot/v1/discord/${ids.member}/status`, null)).status).toBe(401);
    expect((await get(t, `/bot/v1/discord/${ids.member}`)).status).toBe(404);
    expect((await get(t, "/bot/v1/discord")).status).toBe(404);
  });
});

describe("GET /bot/v1/discord/<id>/member", () => {
  const day = 24 * 3600000;
  async function world() {
    const t = setup();
    const member = await account(t, "anggota@example.com", { discordId: ids.member });
    const other = await account(t, "lain@example.com");
    const now = Date.now();
    const ids2 = await t.db.transaction(async (db) => {
      const base = { description: "Kerjakan.", revision: 1, createdBy: other, createdAt: now, updatedAt: now, publishedAt: now };
      const cohortId = await db.insert(cohorts).values({ slug: "catalyst", name: "GDGoC Catalyst 2026/27", roles: [{ key: "hacker", name: "Hacker" }, { key: "hipster", name: "Hipster" }], status: "active", createdBy: other, createdAt: now, updatedAt: now }).returning().then(([row]) => row.id);
      const ended = await db.insert(cohorts).values({ slug: "lama", name: "Kohort lama", roles: [{ key: "hacker", name: "Hacker" }], status: "ended", createdBy: other, createdAt: now, updatedAt: now }).returning().then(([row]) => row.id);
      await db.insert(enrolments).values({ cohortId, email: "anggota@example.com", name: "Anggota", role: "hacker", ownerId: member, status: "active", importedAt: now, importedBy: other });
      await db.insert(enrolments).values({ cohortId: ended, email: "anggota@example.com", name: "Anggota", role: "hacker", ownerId: member, status: "withdrawn", importedAt: now, importedBy: other });
      const forAll = await db.insert(assignments).values({ ...base, title: "Untuk semua member", slug: "untuk-semua", status: "published", audience: ["member", "core", "bod"], dueAt: now + 2 * day }).returning().then(([row]) => row.id);
      const hacker = await db.insert(assignments).values({ ...base, title: "Tugas hacker", status: "published", cohortId, cohortRoles: ["hacker"], dueAt: now + day }).returning().then(([row]) => row.id);
      await db.insert(assignments).values({ ...base, title: "Tugas hipster", status: "published", cohortId, cohortRoles: ["hipster"], dueAt: now + day });
      await db.insert(assignments).values({ ...base, title: "Khusus Core Team", status: "published", audience: ["core"] });
      await db.insert(assignments).values({ ...base, title: "Draf", status: "draft", audience: ["member"] });
      await db.insert(assignments).values({ ...base, title: "Ditutup", status: "closed", audience: ["member"] });
      const flag = await db.insert(assignments).values({ ...base, title: "Join Discord", status: "published", audience: ["member"], kind: "flag", maxPoints: 100, minPoints: 10, decrement: 5 }).returning().then(([row]) => row.id);
      await db.insert(assignmentSubmissions).values({ assignmentId: hacker, ownerId: member, answer: "Selesai.", revision: 1, submittedAt: now - 1000, score: 90, feedback: "Bagus.", reviewedAt: now, reviewedBy: other });
      await db.insert(assignmentSubmissions).values({ assignmentId: forAll, ownerId: other, answer: "Punya orang lain.", revision: 1, submittedAt: now });
      await db.insert(flagSolves).values({ assignmentId: flag, ownerId: member, points: 100, place: 1, solvedAt: now - 500 });
      return { cohortId, forAll, hacker, flag };
    });
    return { t, member, ...ids2, now };
  }

  it("gives a linked member their name, active cohorts, and the open tasks they see with their own progress, nothing more", async () => {
    const { t, cohortId, forAll, hacker, flag, now } = await world();
    const response = await get(t, `/bot/v1/discord/${ids.member}/member`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const { member } = JSON.parse(await response.text());
    expect(Object.keys(member).sort()).toEqual(["cohorts", "name", "tasks"]);
    expect(member.name).toBe("Nama anggota");
    expect(member.cohorts).toEqual([{ id: cohortId, name: "GDGoC Catalyst 2026/27", role: { key: "hacker", name: "Hacker" } }]);
    expect(member.tasks.map((task: { title: string }) => task.title)).toEqual(["Tugas hacker", "Untuk semua member", "Join Discord"]);
    const [first, second, third] = member.tasks;
    expect(first).toMatchObject({ id: hacker, cohort: { id: cohortId, name: "GDGoC Catalyst 2026/27", roles: ["hacker"] }, progress: { submittedAt: now - 1000, late: false, reviewed: true, revisionRequested: false } });
    expect(Object.keys(first.progress).sort()).toEqual(["late", "reviewed", "revisionRequested", "submittedAt"]);
    expect(JSON.stringify(member)).not.toMatch(/score|feedback|Bagus|anggota@example\.com/);
    expect(second).toMatchObject({ id: forAll, url: "https://staging.example/dashboard/tugas/untuk-semua", progress: { submittedAt: null, late: false, reviewed: false, revisionRequested: false } });
    expect(third).toMatchObject({ id: flag, kind: "flag", progress: { submittedAt: now - 500, reviewed: true } });
  });

  it("gives a Core Team member the Core Team tasks they see on the site", async () => {
    const { t, member } = await world();
    await t.db.update(memberProfiles).set({ memberType: "core", tagConfirmedAt: Date.now() }).where(eq(memberProfiles.ownerId, member));
    const { member: data } = JSON.parse(await (await get(t, `/bot/v1/discord/${ids.member}/member`)).text());
    expect(data.tasks.map((task: { title: string }) => task.title)).toEqual(["Tugas hacker", "Untuk semua member", "Khusus Core Team"]);
  });

  it("says a review is stale after the member handed in again, and that a revision was asked for", async () => {
    const { t, hacker, now } = await world();
    await t.db.update(assignmentSubmissions).set({ submittedAt: now + 1000, revisionRequestedAt: now }).where(eq(assignmentSubmissions.assignmentId, hacker));
    const { member } = JSON.parse(await (await get(t, `/bot/v1/discord/${ids.member}/member`)).text());
    expect(member.tasks[0].progress).toEqual({ submittedAt: now + 1000, late: false, reviewed: false, revisionRequested: true });
  });

  it("answers null, the same for each, for an unlinked ID, a deactivated or deleted account, a non-member and one still onboarding", async () => {
    const { t, member } = await world();
    await account(t, "nonaktif@example.com", { deactivated: true, discordId: ids.deactivated });
    await account(t, "peserta@example.com", { member: false, discordId: ids.participant });
    await account(t, "baru@example.com", { onboarded: false, discordId: ids.forming });
    for (const id of [ids.nobody, ids.deactivated, ids.participant, ids.forming]) {
      const response = await get(t, `/bot/v1/discord/${id}/member`);
      expect(response.status).toBe(200);
      expect((JSON.parse(await response.text())).member).toBeNull();
    }
    await t.db.delete(authUser).where(eq(authUser.id, member));
    expect((JSON.parse(await (await get(t, `/bot/v1/discord/${ids.member}/member`)).text())).member).toBeNull();
    expect((await get(t, "/bot/v1/discord/abc/member")).status).toBe(400);
    expect((await get(t, `/bot/v1/discord/${ids.member}/member`, null)).status).toBe(401);
  });
});
