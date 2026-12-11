import { afterAll, beforeAll, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { t } from "elysia";
import { apiTest, type ApiTest } from "../../../test/api";
import { authUser } from "../../db/schema/auth";
import { memberProfiles, roleAssignments, roles, viewAs } from "../../db/schema/members";
import { query } from "../../functions";
import { requirePermission, shownAccess } from "./permissions";

let api: ApiTest;
beforeAll(async () => {
  api = await apiTest({ APPRECIATION_ADMIN_EMAILS: "owner@example.org" });
  const ids = ["tech", "staff", "target", "owner", "unverified", "fresh", "inactive"];
  const at = new Date();
  await api.run(async (db) => {
    await db.insert(authUser).values(ids.map((id) => ({ id, name: id, email: `${id}@example.org`, emailVerified: id !== "unverified", createdAt: at, updatedAt: at })));
    await db.insert(memberProfiles).values(ids.filter((id) => id !== "fresh").map((id) => ({
      ownerId: id, fullName: id, campus: "IPB", studyProgram: "TI", nextStep: 6 as const, revision: 1, updatedAt: 1, completedAt: 1,
      deactivatedAt: id === "inactive" ? 1 : null,
    })));
    await db.insert(roles).values([
      { id: "tech-role", name: "Technical", permissions: ["league.view", "retired.key"], tagDivision: "Technical" },
      { id: "review", name: "Review", permissions: ["appreciations.review"] },
      { id: "staff-role", name: "Staff", permissions: ["impersonate.view", "appreciations.review"] },
    ].map((role) => ({ ...role, description: "", updatedBy: "", updatedAt: 1 })));
    await db.insert(roleAssignments).values([
      ["tech", "review"], ["target", "review"], ["staff", "staff-role"], ["unverified", "review"], ["inactive", "review"],
    ].map(([ownerId, roleId]) => ({ ownerId, roleId, assignedBy: "owner", assignedAt: 1 })));
  });
});
afterAll(() => api.database.drop());

const snapshot = query({ args: t.Object({}), handler: async (ctx) => {
  const access = await shownAccess(ctx);
  return access && { id: access.user.id, role: access.role, keys: [...access.permissions].sort() };
} });
const review = query({ args: t.Object({}), handler: async (ctx) => (await requirePermission(ctx, "appreciations.review")).user.id });

it("combines assignments with confirmed Core Team and BoD tags, and drops retired keys", async () => {
  const caller = api.withIdentity({ subject: "tech" });
  const tag = api.database.db;
  for (const [memberType, tagConfirmedAt, expected] of [
    ["core", null, ["appreciations.review"]], ["member", 1, ["appreciations.review"]],
    ["core", 1, ["appreciations.review", "league.view"]], ["bod", 1, ["appreciations.review", "league.view"]],
  ] as const) {
    await tag.update(memberProfiles).set({ memberType, tagConfirmedAt, division: "Technical" }).where(eq(memberProfiles.ownerId, "tech"));
    expect(await caller.query(snapshot, {})).toEqual({ id: "tech", role: "member", keys: [...expected] });
  }
});

it("refuses unverified, incomplete and disabled members before considering their key", async () => {
  for (const [subject, code] of [["unverified", "UNAUTHENTICATED"], ["fresh", "ONBOARDING"], ["inactive", "DEACTIVATED"]]) {
    const caller = api.withIdentity({ subject, email: "owner@example.org", emailVerified: true });
    expect((await caller.query(snapshot, {}))?.keys).toEqual([]);
    await expect(caller.query(review, {})).rejects.toMatchObject({ code });
  }
});

it("scopes a member view to one session and rechecks both accounts' permissions on each read", async () => {
  const db = api.database.db;
  const subject = "staff", sessionId = "view-session";
  await db.insert(viewAs).values({ actorId: subject, sessionId, targetId: "target", mode: "user", detail: "user", reason: "Investigate a membership issue", startedAt: Date.now(), expiresAt: Date.now() + 900_000 });
  const viewing = api.withIdentity({ subject, sessionId });
  expect(await viewing.query(review, {})).toBe("target");
  expect(await api.withIdentity({ subject, sessionId: "other" }).query(review, {})).toBe("staff");
  await db.insert(roleAssignments).values({ ownerId: "target", roleId: "tech-role", assignedBy: "owner", assignedAt: 1 });
  expect(await viewing.query(review, {})).toBe("staff");
  await db.update(viewAs).set({ targetId: "owner" }).where(eq(viewAs.sessionId, sessionId));
  expect(await viewing.query(review, {})).toBe("staff");
  await db.update(viewAs).set({ targetId: null, mode: "role", roleId: "review" }).where(eq(viewAs.sessionId, sessionId));
  expect(await viewing.query(snapshot, {})).toEqual({ id: "staff", role: "member", keys: ["appreciations.review"] });
  await db.update(roles).set({ permissions: ["appreciations.review"] }).where(eq(roles.id, "staff-role"));
  await db.update(viewAs).set({ roleId: null }).where(eq(viewAs.sessionId, sessionId));
  expect(await viewing.query(review, {})).toBe("staff"); // revoking impersonate.view restores the real account
});
