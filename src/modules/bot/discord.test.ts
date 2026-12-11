import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import { leagueSeason, type LeagueTrack } from "../../../packages/shared/src/lib/league-team";
import { testConfig } from "../../../test/config";
import { testDatabase } from "../../../test/db";
import { createApp } from "../../app";
import { authUser } from "../../db/schema/auth";
import { botRequests, discordLinks } from "../../db/schema/discord";
import { leagueTeamMembers, leagueTeams } from "../../db/schema/league";
import { memberProfiles } from "../../db/schema/members";
import { assignments, assignmentSubmissions, cohorts, enrolments, flagSolves } from "../../db/schema/programs";

const key = "bot-key-0123456789abcdef";
let database: Awaited<ReturnType<typeof testDatabase>>;
beforeAll(async () => { database = await testDatabase(); });
afterAll(async () => { await database.drop(); });
afterEach(async () => {
  for (const table of [botRequests, discordLinks, authUser, memberProfiles, leagueTeamMembers, leagueTeams, assignments, assignmentSubmissions, cohorts, enrolments, flagSolves]) {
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
    if (discordId) await db.insert(discordLinks).values({ ownerId, discordId, username: `user${discordId}`, linkedAt: Date.now(), joinStatus: "joined", attempts: 1 });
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

