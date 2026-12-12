import { afterEach, beforeEach, setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { type ApiTest, apiTest } from "../../../test/api";
import { authUser, leagueParticipants, leagueTeamMembers, memberProfiles } from "../../db/schema";
import { mine } from "./mine";
import { create } from "./teams";

export const at = (iso: string) => setSystemTime(Date.parse(iso));
export const profileValues = { fullName: "Rania Putri", institutionKind: "campus", campus: "IPB University", studyProgram: "Ilmu Komputer" } as const;
export const rowsOf = (t: ApiTest, teamId: string) => t.run((db) => db.select().from(leagueTeamMembers).where(eq(leagueTeamMembers.teamId, teamId)));

// One isolated database per case. Set the clock inside the registration window unless the case moves it.
export function leagueTests() {
  const tests: ApiTest[] = [];
  beforeEach(() => at("2026-12-10T10:00:00+07:00"));
  afterEach(async () => {
    setSystemTime();
    for (const t of tests.splice(0)) await t.database.drop();
  });
  return async (env: Record<string, string> = {}) => {
    const t = await apiTest({ APPRECIATION_ADMIN_EMAILS: "owner@example.com", ...env }, { queue: true });
    tests.push(t);
    return t;
  };
}

export async function account(t: ApiTest, email: string, { member = true, participant = true, deactivated = false } = {}) {
  const id = crypto.randomUUID(), name = email.split("@")[0], now = Date.now();
  const common = { ...profileValues, ownerId: id, fullName: `Nama ${name}`, completedAt: now, updatedAt: now };
  await t.run(async (db) => {
    await db.insert(authUser).values({ id, name, email, emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
    if (member) await db.insert(memberProfiles).values({ ...common, nextStep: 4, revision: 1, memberType: "member", deactivatedAt: deactivated ? now : null });
    if (participant) await db.insert(leagueParticipants).values({ ...common, season: leagueSeason });
  });
  return Object.assign(t.withIdentity({ subject: id, email }), { id });
}

export type Account = Awaited<ReturnType<typeof account>>;
export async function teamOf(caller: Account) {
  const result = await caller.query(mine, {});
  if (!result.eligible || !result.team) throw new Error("no team");
  return result.team;
}

export async function world(t: ApiTest) {
  const captain = await account(t, "kapten@example.com");
  const teamId = await captain.mutation(create, { name: "  Tim   Hujan ", track: "software" });
  const { inviteCode } = await teamOf(captain);
  return { t, captain, teamId, code: inviteCode! };
}
