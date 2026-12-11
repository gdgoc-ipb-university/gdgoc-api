import { afterAll, beforeAll, expect, it } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { apiTest, type ApiTest } from "../../../test/api";
import { authUser } from "../../db/schema/auth";
import { leagueDocuments, leagueDocumentStatuses, leagueParticipants, leagueTeamMembers, leagueTeams } from "../../db/schema/league";
import { accessLog, memberProfiles, roleAssignments, roles } from "../../db/schema/members";
import { documentDownload } from "./downloads";

let api: ApiTest;
const gone = { code: "NOT_FOUND", message: "Dokumen ini tidak ditemukan.", status: 404 };
const open = (subject: string, documentId = "stored", preview = false) => api.withIdentity({ subject, sessionId: `session-${subject}` })
  .mutation(documentDownload, { documentId, preview });

beforeAll(async () => {
  api = await apiTest({ R2_ENDPOINT: "https://objects.invalid", R2_ACCESS_KEY_ID: "test-key", R2_SECRET_ACCESS_KEY: "test-secret", LEAGUE_SUBMISSIONS_BUCKET: "league" });
  await api.run(async db => {
    const season = "previous-season", at = new Date(1);
    await db.insert(authUser).values(["captain", "bima", "teammate", "outsider", "reviewer", "former"].map(id => ({
      id, name: id, email: `${id}@example.org`, emailVerified: true, createdAt: at, updatedAt: at,
    })));
    await db.insert(memberProfiles).values({ ownerId: "reviewer", fullName: "Reviewer", campus: "IPB", studyProgram: "TI", nextStep: 6, revision: 1, completedAt: 1, updatedAt: 1 });
    await db.insert(roles).values({ id: "documents", name: "Documents", description: "", permissions: ["league.documents.review"], updatedAt: 1, updatedBy: "staff" });
    await db.insert(roleAssignments).values({ ownerId: "reviewer", roleId: "documents", assignedBy: "staff", assignedAt: 1 });
    await db.insert(leagueParticipants).values({ ownerId: "bima", season: leagueSeason, fullName: "Nama Bima", campus: "IPB", studyProgram: "TI", institutionKind: "campus", completedAt: 1, updatedAt: 1 });
    await db.insert(leagueTeams).values({ id: "team", season, name: "Tim A", code: "K7M2Q9XA", inviteToken: "token", track: "software", captainId: "captain", createdBy: "captain", createdAt: 1, updatedAt: 1 });
    await db.insert(leagueTeamMembers).values(["bima", "captain", "teammate"].map(ownerId => ({ ownerId, season, teamId: "team", joinedAt: 1 })));
    await db.insert(leagueTeamMembers).values({ ownerId: "former", season: leagueSeason, teamId: "team", joinedAt: 1 });
    const document = { teamId: "team", ownerId: "bima", season, kind: "pelajar", format: "jpg", key: "team/dokumen/bima.jpg", name: "ktm.jpg", type: "image/jpeg", size: 120, createdBy: "captain", createdAt: 1 };
    await db.insert(leagueDocuments).values([
      ...leagueDocumentStatuses.map(status => ({ ...document, id: status, status })),
      { ...document, id: "former", ownerId: "former", status: "stored" },
      { ...document, id: "orphan", teamId: "missing-team", status: "stored" },
    ]);
  });
});
afterAll(async () => { await api?.database.drop(); });

it("opens the uploaded name without logging for the subject and captain in the team's season", async () => {
  for (const who of ["bima", "captain"]) {
    const url = new URL(await open(who));
    expect(url.pathname).toBe("/league/team/dokumen/bima.jpg");
    expect(url.searchParams.get("response-content-disposition")).toBe('attachment; filename="ktm.jpg"');
  }
  expect(await api.run(db => db.select().from(accessLog).where(inArray(accessLog.actorId, ["bima", "captain"])))).toEqual([]);
});

it("conceals the document from teammates other than its captain or subject, outsiders, and subjects without same-season membership", async () => {
  for (const who of ["teammate", "outsider"]) await expect(open(who, "stored", true)).rejects.toMatchObject(gone);
  await expect(open("former", "former")).rejects.toMatchObject(gone);
});

it("logs reviewer downloads and inline previews under the formatted team, kind and participant name", async () => {
  const filename = "K7M2Q9XA_PELAJAR_Nama-Bima.jpg";
  for (const preview of [false, true]) {
    const url = new URL(await open("reviewer", "stored", preview));
    expect(url.searchParams.get("response-content-disposition")).toBe(`${preview ? "inline" : "attachment"}; filename="${filename}"`);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("300");
  }
  const rows = await api.run(db => db.select({ change: accessLog.change, from: accessLog.from, to: accessLog.to, targetId: accessLog.targetId })
    .from(accessLog).where(eq(accessLog.actorId, "reviewer")));
  const event = { change: "leagueDocumentDownload", from: "Bukti pelajar atau mahasiswa aktif · Nama Bima, tim “Tim A”", to: filename, targetId: "bima" } as const;
  expect(rows).toEqual([event, event]);
});

it("hides absent, orphaned, pending, rejected and replaced documents even from reviewers", async () => {
  for (const id of ["absent", "orphan", "pending", "rejected", "replaced"]) await expect(open("reviewer", id)).rejects.toMatchObject(gone);
});
