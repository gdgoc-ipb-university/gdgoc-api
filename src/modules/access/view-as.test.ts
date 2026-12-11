import { afterAll, beforeAll, beforeEach, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { t } from "elysia";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { type ApiTest, apiTest } from "../../../test/api";
import { viewer } from "../../auth/functions";
import { authUser } from "../../db/schema/auth";
import { leagueParticipants } from "../../db/schema/league";
import { accessLog, memberProfiles, roleAssignments, roles, viewAs } from "../../db/schema/members";
import { query } from "../../functions";
import { shownAccess } from "./permissions";
import { create, list } from "./roles";
import { seedRoles } from "./seed";
import { current, start, stop } from "./view-lifecycle";

// Ported from convex/viewAs.test.ts and convex/functions.test.ts: the cases the other access tests don't already cover.
let api: ApiTest;
let adminRole: string;
const reason = "Tiket #12: pembayaran gagal";
const as = (subject: string, sessionId = subject) => api.withIdentity({ subject, sessionId });
const user = (ownerId: string) => ({ kind: "user" as const, ownerId });
const role = (roleId: string | null) => ({ kind: "role" as const, roleId });
const shown = query({ args: t.Object({}), handler: async (ctx) => {
  const access = await shownAccess(ctx);
  return access && { id: access.user.id, active: access.active };
} });

beforeAll(async () => {
  api = await apiTest({ APPRECIATION_ADMIN_EMAILS: "owner@example.org" });
  await api.mutation(seedRoles, {});
  adminRole = (await api.database.db.select({ id: roles.id }).from(roles).where(eq(roles.system, "admin")))[0]!.id;
  const at = new Date();
  const members: Record<string, string> = { owner: "Aldio", member: "Rania Putri", admin: "Admin", support: "Dukungan", inactive: "Nonaktif", writer: "Penulis" };
  await api.run(async (db) => {
    await db.insert(authUser).values([...Object.keys(members), "entrant"].map((id) => ({ id, name: id, email: `${id}@example.org`, emailVerified: true, createdAt: at, updatedAt: at })));
    await db.insert(memberProfiles).values(Object.entries(members).map(([ownerId, fullName]) => ({
      ownerId, fullName, campus: "IPB", studyProgram: "Ilmu Komputer", nextStep: 4 as const, revision: 1, updatedAt: 1, completedAt: 1,
      memberType: "member" as const, deactivatedAt: ownerId === "inactive" ? 1 : null,
    })));
    await db.insert(leagueParticipants).values({ ownerId: "entrant", season: leagueSeason, fullName: "Bima Siswa", institutionKind: "school",
      campus: "SMA Negeri 1 Bogor", studyProgram: "IPA", completedAt: 1, updatedAt: 1 });
    const fields = { description: "", updatedAt: 1, updatedBy: "test" };
    // Support holds the view key and what reading members needs, but not the rest of Admin's keys.
    await db.insert(roles).values([
      { ...fields, id: "support", name: "Peran Dukungan", permissions: ["impersonate.view", "members.view"] },
      { ...fields, id: "readers", name: "Pembaca", permissions: ["members.view"] },
      { ...fields, id: "writer", name: "Peran Penulis", permissions: ["roles.manage"] },
    ]);
    await db.insert(roleAssignments).values([["admin", adminRole], ["support", "support"], ["writer", "writer"]]
      .map(([ownerId, roleId]) => ({ ownerId: ownerId!, roleId: roleId!, assignedBy: "owner", assignedAt: 1 })));
  });
});
beforeEach(async () => {
  await api.run(async (db) => { await db.delete(viewAs); await db.delete(accessLog); });
});
afterAll(async () => { await api?.database.drop(); });

it("is for holders of impersonate.view: owners by default, not the seeded Admin role", async () => {
  await expect(as("admin").mutation(start, { target: user("member"), reason })).rejects.toThrow("Lihat sebagai");
  await expect(as("member").mutation(start, { target: user("admin"), reason })).rejects.toThrow("Lihat sebagai");
  expect(await as("owner").mutation(start, { target: user("member"), reason })).toEqual({ expiresAt: expect.any(Number), home: "dashboard" });
});

it("lets a viewer see a member, a participant, a role within its keys and a member without a role", async () => {
  const support = as("support");
  for (const target of [user("member"), user("entrant"), role("readers"), role(null)]) {
    await support.mutation(start, { target, reason });
    expect(await support.query(current, {})).toMatchObject({ allowed: true });
    await support.mutation(stop, {});
  }
  expect(await support.query(current, {})).toBeNull();
});

it("logs each start and end with the member or role, the length and the reason", async () => {
  const owner = as("owner");
  await owner.mutation(start, { target: user("member"), reason });
  await owner.mutation(stop, {});
  await owner.mutation(stop, {});
  await owner.mutation(start, { target: role(adminRole), reason: "Cek menu staf Admin", minutes: 60 });
  await owner.mutation(stop, {});
  const rows = await api.database.db.select({ actorId: accessLog.actorId, targetId: accessLog.targetId, change: accessLog.change,
    from: accessLog.from, to: accessLog.to, detail: accessLog.detail, roleId: accessLog.roleId }).from(accessLog);
  const asMember = { actorId: "owner", targetId: "member", detail: "user", roleId: null };
  const asAdmin = { actorId: "owner", targetId: "", detail: "role:Admin", roleId: adminRole };
  expect(rows).toHaveLength(4);
  expect(rows).toEqual(expect.arrayContaining([
    { ...asMember, change: "viewAsStarted", from: "30", to: reason }, { ...asMember, change: "viewAsEnded", from: "", to: "stopped" },
    { ...asAdmin, change: "viewAsStarted", from: "60", to: "Cek menu staf Admin" }, { ...asAdmin, change: "viewAsEnded", from: "", to: "stopped" },
  ]));
});

it("shows a deactivated member as deactivated", async () => {
  const owner = as("owner");
  await owner.mutation(start, { target: user("inactive"), reason });
  expect(await owner.query(current, {})).toMatchObject({ kind: "member", name: "Nonaktif", allowed: true });
  expect(await owner.query(shown, {})).toEqual({ id: "inactive", active: false });
  expect(await owner.query(viewer, {})).toMatchObject({ id: "inactive", owner: false });
  // Member pages refuse the view as they refuse the deactivated member.
  await expect(owner.query(list, {})).rejects.toMatchObject({ code: "DEACTIVATED" });
});

it("lets the member, and the viewer's other sessions, write as usual", async () => {
  const draft = { description: "", permissions: [], tagDivision: null };
  await as("owner").mutation(start, { target: user("writer"), reason });
  await expect(as("owner").mutation(create, { ...draft, name: "Dari tampilan" })).rejects.toMatchObject({ code: "VIEW_AS_READ_ONLY" });
  expect(await as("writer").mutation(create, { ...draft, name: "Dari member" })).toEqual(expect.any(String));
  expect(await as("owner", "phone").mutation(create, { ...draft, name: "Dari ponsel" })).toEqual(expect.any(String));
  expect((await api.database.db.select({ name: roles.name }).from(roles)).map(({ name }) => name)).not.toContain("Dari tampilan");
});
