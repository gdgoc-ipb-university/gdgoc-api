import { afterAll, beforeAll, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { apiTest, type ApiTest } from "../../../test/api";
import { authUser } from "../../db/schema/auth";
import { leagueTeamMembers, leagueTeams, leagueUploads } from "../../db/schema/league";
import { accessLog, memberProfiles, roleAssignments, roles } from "../../db/schema/members";
import { uploadDownload } from "./downloads";

let api: ApiTest;
const open = (subject: string, uploadId: string) => api.withIdentity({ subject }).mutation(uploadDownload, { uploadId });
const refused = { code: "NOT_FOUND", status: 404, message: "Berkas ini tidak ditemukan." };

beforeAll(async () => {
  api = await apiTest({
    R2_ENDPOINT: "https://files.example.invalid", R2_ACCESS_KEY_ID: "test-id", R2_SECRET_ACCESS_KEY: "test-secret",
    LEAGUE_SUBMISSIONS_BUCKET: "works",
  });
  await api.run(async db => {
    const at = new Date();
    await db.insert(authUser).values(["member", "staff", "reviewer", "former", "outsider"].map(id => ({
      id, email: `${id}@example.org`, emailVerified: true, name: id, createdAt: at, updatedAt: at,
    })));
    await db.insert(memberProfiles).values(["staff", "reviewer"].map(ownerId => ({
      ownerId, fullName: ownerId, campus: "IPB", studyProgram: "TI", nextStep: 6 as const, revision: 1, updatedAt: 1, completedAt: 1,
    })));
    for (const [id, permission] of [["staff", "league.view"], ["reviewer", "league.documents.review"]]) {
      await db.insert(roles).values({ id, name: id, permissions: [permission], description: "", updatedBy: "owner", updatedAt: 1 });
      await db.insert(roleAssignments).values({ roleId: id, ownerId: id, assignedBy: "owner", assignedAt: 1 });
    }
    await db.insert(leagueTeams).values({
      id: "team", name: "Tim Anggrek", track: "software", code: "TL42", inviteToken: "invite", season: "archived",
      captainId: "captain", createdBy: "captain", createdAt: 1, updatedAt: 1,
    });
    await db.insert(leagueTeamMembers).values([
      { teamId: "team", season: "archived", ownerId: "member", joinedAt: 1 },
      { teamId: "team", season: "earlier", ownerId: "former", joinedAt: 1 },
      { teamId: "other-team", season: "archived", ownerId: "outsider", joinedAt: 1 },
    ]);
    const upload = {
      teamId: "team", season: "archived", field: "poster", format: "png", name: "Poster final.png", type: "image/png",
      size: 4000, createdBy: "captain", createdAt: 2,
    };
    await db.insert(leagueUploads).values([
      { ...upload, id: "stored", key: "archive/obj", status: "stored" },
      { ...upload, id: "pending", key: "archive/pending", status: "pending" },
      { ...upload, id: "rejected", key: "archive/rejected", status: "rejected" },
      { ...upload, id: "orphan", key: "archive/orphan", status: "stored", teamId: "deleted-team" },
    ]);
  });
});
afterAll(async () => { await api?.database.drop(); });

it("opens under the uploaded name without auditing a teammate in the team's season", async () => {
  const url = new URL(await open("member", "stored"));
  expect(url.pathname).toBe("/works/archive/obj");
  expect(url.searchParams.get("response-content-disposition")).toBe('attachment; filename="Poster_final.png"');
  expect(await api.run(db => db.select().from(accessLog).where(eq(accessLog.actorId, "member")))).toEqual([]);
});

it("names a league viewer's copy by team, track and item and records its captain and team", async () => {
  const url = new URL(await open("staff", "stored"));
  expect(url.pathname).toBe("/works/archive/obj");
  expect(url.searchParams.get("response-content-disposition")).toBe('attachment; filename="TL42_SOFTWARE_POSTER.png"');
  expect(await api.run(db => db.select().from(accessLog).where(eq(accessLog.actorId, "staff")))).toEqual([
    expect.objectContaining({ actorId: "staff", targetId: "captain", change: "leagueFileDownload", from: "Tim Anggrek", to: "TL42_SOFTWARE_POSTER.png", viewAs: null }),
  ]);
});

it("conceals stored work from another team, another season, and a document-only reviewer", async () => {
  for (const subject of ["outsider", "former", "reviewer"]) await expect(open(subject, "stored")).rejects.toMatchObject(refused);
});

it("conceals unstored uploads, missing uploads and missing teams even from league viewers", async () => {
  for (const id of ["pending", "rejected", "missing", "orphan"]) await expect(open("staff", id)).rejects.toMatchObject(refused);
});
