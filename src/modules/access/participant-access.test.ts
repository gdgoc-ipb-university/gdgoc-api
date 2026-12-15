import { afterAll, beforeAll, expect, it } from "bun:test";
import { t } from "elysia";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { apiTest, type ApiTest } from "../../../test/api";
import { authUser } from "../../db/schema/auth";
import { leagueParticipants } from "../../db/schema/league";
import { memberProfiles } from "../../db/schema/members";
import { query } from "../../functions";
import { participantAccess, requireLeagueAccount, requireMember, requireParticipant } from "./permissions";
import { start, stop } from "./view-lifecycle";

let api: ApiTest;
const as = (subject: string, sessionId?: string) => api.withIdentity({ subject, sessionId, emailVerified: true });
const args = t.Object({});
const member = query({ args, handler: async ctx => (await requireMember(ctx)).profile.ownerId });
const leagueAccount = query({ args, handler: async ctx => (await requireLeagueAccount(ctx)).user.id });
const participant = query({ args, handler: async ctx => (await requireParticipant(ctx)).participant.fullName });
const standing = query({ args, handler: async ctx => {
  const access = await participantAccess(ctx);
  return access && { id: access.user.id, active: access.active, name: access.participant?.fullName ?? null };
} });

beforeAll(async () => {
  api = await apiTest({ APPRECIATION_ADMIN_EMAILS: "owner@example.org" });
  await api.run(async db => {
    const at = new Date();
    await db.insert(authUser).values(["owner", "entrant", "past", "inactive", "unverified"].map(id => ({
      id, name: id, email: `${id}@example.org`, emailVerified: id !== "unverified", createdAt: at, updatedAt: at,
    })));
    await db.insert(memberProfiles).values(["owner", "past", "inactive"].map(ownerId => ({
      ownerId, fullName: ownerId, campus: "IPB", studyProgram: "TI", nextStep: 6 as const, revision: 1, completedAt: 1,
      deactivatedAt: ownerId === "inactive" ? 1 : null, updatedAt: 1,
    })));
    await db.insert(leagueParticipants).values(["owner", "entrant", "inactive", "unverified", "past"].map(ownerId => ({
      ownerId, season: ownerId === "past" ? "previous-season" : leagueSeason, fullName: `Peserta ${ownerId}`,
      institutionKind: "campus" as const, campus: "IPB", studyProgram: "TI", completedAt: 1, updatedAt: 1,
    })));
  });
});
afterAll(async () => { await api?.database.drop(); });

it("does not accept a claimed verified email or a registration without a verified account", async () => {
  for (const caller of [api, as("unverified"), as("deleted")]) {
    expect(await caller.query(standing, {})).toBeNull();
    for (const guard of [member, leagueAccount, participant]) await expect(caller.query(guard, {})).rejects.toMatchObject({ code: "UNAUTHENTICATED", status: 401 });
  }
});

it("separates membership from registration and ignores earlier seasons", async () => {
  expect(await as("entrant").query(participant, {})).toBe("Peserta entrant");
  await expect(as("entrant").query(member, {})).rejects.toMatchObject({ code: "ONBOARDING" });
  expect(await as("past").query(member, {})).toBe("past");
  expect(await as("past").query(leagueAccount, {})).toBe("past");
  await expect(as("past").query(participant, {})).rejects.toMatchObject({ code: "PROFILE" });
});

it("reports inactive standing but refuses all three protected operations", async () => {
  const caller = as("inactive");
  expect(await caller.query(standing, {})).toEqual({ id: "inactive", active: false, name: "Peserta inactive" });
  for (const guard of [member, leagueAccount, participant]) await expect(caller.query(guard, {})).rejects.toMatchObject({ code: "DEACTIVATED", status: 403 });
});

it("resolves participant reads as the viewed user, but keeps the actor's account in a role view", async () => {
  const caller = as("owner", "support-session"), other = as("owner", "other-session");
  const reason = "Tiket pendaftaran peserta";
  await caller.mutation(start, { target: { kind: "user", ownerId: "entrant" }, reason });
  expect(await caller.query(participant, {})).toBe("Peserta entrant");
  await expect(caller.query(member, {})).rejects.toMatchObject({ code: "ONBOARDING" });
  expect(await other.query(participant, {})).toBe("Peserta owner");
  await caller.mutation(stop, {});
  await caller.mutation(start, { target: { kind: "role", roleId: null }, reason });
  expect(await caller.query(member, {})).toBe("owner");
  expect(await caller.query(participant, {})).toBe("Peserta owner");
});
