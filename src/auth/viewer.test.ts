import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type ApiTest, apiTest } from "../../test/api";
import { authUser } from "../db/schema/auth";
import { memberProfiles, roleAssignments, roles, viewAs } from "../db/schema/members";
import { viewer } from "./functions";

let api: ApiTest;
beforeAll(async () => {
  api = await apiTest({ APPRECIATION_ADMIN_EMAILS: "owner@example.org,pending@example.org" });
  await api.run(async (tx) => {
    const timestamps = { createdAt: new Date(0), updatedAt: new Date(0) };
    await tx.insert(authUser).values([
      { ...timestamps, id: "owner", name: "Ayu", email: "owner@example.org", emailVerified: true },
      { ...timestamps, id: "pending", name: "Dwi", email: "pending@example.org", emailVerified: false },
      { ...timestamps, id: "reviewer", name: "Bima", email: "reviewer@example.org", emailVerified: true },
    ]);
    await tx.insert(memberProfiles).values({
      ownerId: "reviewer", fullName: "Bima Putra", memberType: "core", campus: "IPB", studyProgram: "CS",
      nextStep: 6, revision: 1, updatedAt: 1, completedAt: 1,
    });
    await tx.insert(roles).values({
      id: "review", name: "Reviewer", description: "", permissions: ["appreciations.review"], updatedBy: "owner", updatedAt: 1,
    });
    await tx.insert(roleAssignments).values({ ownerId: "reviewer", roleId: "review", assignedBy: "owner", assignedAt: 1 });
    const view = { actorId: "owner", startedAt: 1, expiresAt: Number.MAX_SAFE_INTEGER, reason: "Preview" };
    await tx.insert(viewAs).values([
      { ...view, sessionId: "role-view", mode: "role", detail: "Member tanpa peran" },
      { ...view, sessionId: "user-view", mode: "user", targetId: "reviewer", detail: "Bima Putra" },
    ]);
  });
});
afterAll(() => api.database.drop());

const reviewer = { id: "reviewer", name: "Bima Putra", email: "reviewer@example.org", memberType: "core", isAdmin: true, owner: false } as const;
const owner = { id: "owner", name: "Ayu", email: "owner@example.org", memberType: null, isAdmin: true, owner: true };

describe("auth.viewer", () => {
  it("returns null when signed out, but shows an unverified account without privileges", async () => {
    expect(await api.query(viewer, {})).toBeNull();
    expect(await api.withIdentity({ subject: "pending" }).query(viewer, {})).toEqual({
      id: "pending", name: "Dwi", email: "pending@example.org", memberType: null, isAdmin: false, owner: false,
    });
  });

  it("shows the profile name and review flag without marking a reviewer as an owner", async () => {
    expect(await api.withIdentity({ subject: "reviewer" }).query(viewer, {})).toEqual(reviewer);
  });

  it("shows owner and review flags even before the owner has a profile", async () => {
    expect(await api.withIdentity({ subject: "owner" }).query(viewer, {})).toEqual(owner);
  });

  it("shows the target viewer in a user view and the actor without owner privileges in a role view", async () => {
    expect(await api.withIdentity({ subject: "owner", sessionId: "user-view" }).query(viewer, {})).toEqual(reviewer);
    expect(await api.withIdentity({ subject: "owner", sessionId: "role-view" }).query(viewer, {})).toEqual({
      ...owner, isAdmin: false, owner: false,
    });
  });
});
