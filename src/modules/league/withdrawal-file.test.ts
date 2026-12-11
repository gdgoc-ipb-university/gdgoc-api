import { afterAll, beforeAll, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { apiTest, type ApiTest } from "../../../test/api";
import { authUser } from "../../db/schema/auth";
import { leagueParticipants, leagueTeamMembers, leagueTeams, leagueWithdrawals } from "../../db/schema/league";
import { accessLog, memberProfiles, roleAssignments, roles } from "../../db/schema/members";
import { withdrawalDownload } from "./downloads";

let api: ApiTest;
const open = (subject: string, withdrawalId: string) => api.withIdentity({ subject }).mutation(withdrawalDownload, { withdrawalId });
const gone = { code: "NOT_FOUND", status: 404, message: "Pengajuan ini tidak ditemukan." };
const cases = [
  { kind: "removal", state: "waiting", ownerId: "captain", targetId: "target", file: "SW01_PENGELUARAN-ANGGOTA_Bima-Putra.pdf", from: "Pengeluaran anggota · Bima Putra oleh kapten Ayu Sari, tim “Meranti”" },
  { kind: "member", state: "confirmed", ownerId: "target", targetId: "target", file: "SW01_PENGUNDURAN-ANGGOTA_Bima-Putra.pdf", from: "Pengunduran diri anggota · Bima Putra, tim “Meranti”" },
  { kind: "team", state: "refused", ownerId: "captain", targetId: "captain", file: "SW01_PENGUNDURAN-TIM_Ayu-Sari.pdf", from: "Pengunduran diri tim · Ayu Sari, tim “Meranti”" },
] as const;

beforeAll(async () => {
  api = await apiTest({ R2_ENDPOINT: "https://r2.example.invalid", LEAGUE_SUBMISSIONS_BUCKET: "statements", R2_ACCESS_KEY_ID: "test-id", R2_SECRET_ACCESS_KEY: "test-secret" });
  await api.run(async db => {
    const at = new Date(), teamId = "meranti";
    const names = { captain: "Ayu Sari", target: "Bima Putra", teammate: "Nia", reviewer: "Rini", otherStaff: "Abdi" };
    await db.insert(authUser).values(Object.keys(names).map(id => ({ id, name: id, email: `${id}@example.org`, emailVerified: true, createdAt: at, updatedAt: at })));
    await db.insert(leagueTeams).values({ id: teamId, season: leagueSeason, name: "Meranti", track: "software", code: "SW01", inviteToken: "invite", captainId: "captain", createdBy: "captain", createdAt: 1, updatedAt: 1 });
    const members = ["captain", "target", "teammate"] as const;
    await db.insert(leagueTeamMembers).values(members.map(ownerId => ({ ownerId, teamId, season: leagueSeason, joinedAt: 1 })));
    await db.insert(leagueParticipants).values(members.map(ownerId => ({ ownerId, fullName: names[ownerId], season: leagueSeason, institutionKind: "campus" as const, campus: "IPB", studyProgram: "TI", completedAt: 1, updatedAt: 1 })));
    for (const [id, permissions] of [["reviewer", ["league.withdrawals.review"]], ["otherStaff", ["league.view", "league.documents.review"]]] as const) {
      await db.insert(memberProfiles).values({ ownerId: id, fullName: names[id], campus: "IPB", studyProgram: "TI", nextStep: 6, completedAt: 1, updatedAt: 1, revision: 1 });
      await db.insert(roles).values({ id, permissions: [...permissions], name: id, description: "", updatedBy: "admin", updatedAt: 1 });
      await db.insert(roleAssignments).values({ ownerId: id, roleId: id, assignedBy: "admin", assignedAt: 1 });
    }
    const base = { season: leagueSeason, teamId, ownerId: "captain", size: 42, createdAt: 1, name: "surat-asli.pdf" };
    await db.insert(leagueWithdrawals).values(cases.map(({ kind, state, ownerId, targetId }) => ({
      ...base, id: kind, ownerId, targetId: kind === "removal" ? targetId : null, kind, state, key: `letters/${kind}.pdf`,
    })));
    await db.insert(leagueWithdrawals).values((["pending", "rejected", "cancelled"] as const).map(state => ({ ...base, id: state, kind: "team" as const, state, key: `letters/${state}.pdf` })));
    await db.insert(leagueWithdrawals).values({ ...base, id: "orphan", teamId: "deleted-team", kind: "team", state: "waiting", key: "letters/orphan.pdf" });
  });
});
afterAll(async () => { await api?.database.drop(); });

it("opens the requester's original statement without an audit, but not a teammate's or the removal target's", async () => {
  for (const { kind, ownerId } of cases) {
    const url = new URL(await open(ownerId, kind));
    expect(url.pathname).toBe(`/statements/letters/${kind}.pdf`);
    expect(url.searchParams.get("response-content-disposition")).toBe('attachment; filename="surat-asli.pdf"');
    expect(await api.run(db => db.select().from(accessLog).where(eq(accessLog.actorId, ownerId)))).toEqual([]);
  }
  for (const id of ["teammate", "target", "otherStaff"]) await expect(open(id, "removal")).rejects.toMatchObject(gone);
  await expect(open("captain", "member")).rejects.toMatchObject(gone);
});

it("lets a withdrawal reviewer open each accepted state under the matching staff filename and audit subject", async () => {
  for (const { kind, file } of cases) {
    const url = new URL(await open("reviewer", kind));
    expect(url.pathname).toBe(`/statements/letters/${kind}.pdf`);
    expect(url.searchParams.get("response-content-disposition")).toBe(`attachment; filename="${file}"`);
  }
  const logs = await api.run(db => db.select({ change: accessLog.change, targetId: accessLog.targetId, from: accessLog.from, to: accessLog.to })
    .from(accessLog).where(eq(accessLog.actorId, "reviewer")));
  expect(logs).toHaveLength(cases.length);
  for (const { file, targetId, from } of cases) expect(logs).toContainEqual({ change: "leagueWithdrawalDownload", targetId, from, to: file });
});

it("hides incomplete, rejected, cancelled, missing and orphaned statements even from the requester or reviewer", async () => {
  for (const id of ["pending", "rejected", "cancelled", "missing", "orphan"]) {
    for (const caller of ["captain", "reviewer"]) await expect(open(caller, id)).rejects.toMatchObject(gone);
  }
});
