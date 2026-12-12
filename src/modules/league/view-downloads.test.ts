import { expect, it } from "bun:test";
import { serializeSignedCookie } from "better-call";
import { eq } from "drizzle-orm";
import { fileOpens } from "../../../packages/shared/src/lib/view-as";
import { testConfig } from "../../../test/config";
import { testDatabase } from "../../../test/db";
import { createApp } from "../../app";
import { authSession, authUser } from "../../db/schema/auth";
import { leagueDocuments, leagueTeamMembers, leagueTeams, leagueUploads, leagueWithdrawals } from "../../db/schema/league";
import { accessLog, memberProfiles, viewAs } from "../../db/schema/members";

it("signs only the viewed account's files, with the real actor on every successful open", async () => {
  const database = await testDatabase();
  try {
    const { db } = database;
    const config = testConfig({ APPRECIATION_ADMIN_EMAILS: "staff@example.org", R2_ACCOUNT_ID: "test", R2_ACCESS_KEY_ID: "reader",
      R2_SECRET_ACCESS_KEY: "test-secret", LEAGUE_SUBMISSIONS_BUCKET: "league-test" });
    const app = createApp({ db, config }), now = new Date();
    await db.insert(authUser).values(["staff", "entrant"].map(id => ({ id, name: id, email: `${id}@example.org`, emailVerified: true, createdAt: now, updatedAt: now })));
    await db.insert(memberProfiles).values({ ownerId: "staff", fullName: "Staff", campus: "IPB", studyProgram: "IT", nextStep: 6, completedAt: 1, revision: 1, updatedAt: 1 });
    await db.insert(authSession).values({ id: "support", token: "support", userId: "staff", expiresAt: new Date(now.getTime() + 86_400_000), createdAt: now, updatedAt: now });
    await db.insert(leagueTeams).values({ id: "team", name: "Team", season: "2026", track: "software", code: "A", inviteToken: "invite", captainId: "captain", createdBy: "captain", createdAt: 1, updatedAt: 1 });
    await db.insert(leagueTeamMembers).values({ teamId: "team", ownerId: "entrant", season: "2026", joinedAt: 1 });
    const fields = { teamId: "team", season: "2026", createdBy: "entrant", createdAt: 1, format: "pdf", size: 20, type: "application/pdf", status: "stored" as const };
    await db.insert(leagueUploads).values({ ...fields, id: "work", key: "stored/work", name: "work.pdf", field: "proposal" });
    await db.insert(leagueDocuments).values({ ...fields, id: "doc", key: "stored/doc", name: "doc.pdf", ownerId: "entrant", kind: "ktm" });
    await db.insert(leagueWithdrawals).values({ id: "exit", teamId: "team", season: "2026", ownerId: "entrant", kind: "member", key: "stored/exit", name: "exit.pdf", size: 20, state: "waiting", createdAt: 1 });
    const cookie = (await serializeSignedCookie("better-auth.session_token", "support", config.betterAuthSecret)).split(";")[0]!;
    const post = (path: string, body: object, origin: string | null = config.siteUrl, api = app) => api.handle(new Request(`${config.siteUrl}${path}`, {
      method: "POST", headers: { cookie, "content-type": "application/json", ...(origin && { origin }) }, body: JSON.stringify(body),
    }));
    const reason = "Periksa berkas pendaftaran";
    expect((await post("/viewAs/start", { target: { kind: "user", ownerId: "entrant" }, reason })).status).toBe(200);
    const [view] = await db.select().from(viewAs);
    const opens = [
      ["/leagueUploads/download", { uploadId: "work" }, "work", "leagueFileDownload"],
      ["/leagueDocuments/download", { documentId: "doc", preview: true }, "doc", "leagueDocumentDownload"],
      ["/leagueWithdrawals/download", { withdrawalId: "exit" }, "exit", "leagueWithdrawalDownload"],
    ] as const;
    expect(opens.map(([path]) => path.slice(1).replace("/", ":")).sort()).toEqual([...fileOpens].sort());
    for (const [path, body, key, change] of opens) {
      for (const origin of [null, "https://other.example.org"]) expect((await post(path, body, origin)).status).toBe(403);
      const response = await post(path, body);
      expect(response.status).toBe(200);
      const url = new URL(await response.json() as string);
      expect(url.pathname).toBe(`/league-test/stored/${key}`);
      const rows = await db.select().from(accessLog).where(eq(accessLog.change, change));
      expect(rows).toMatchObject([{ actorId: "staff", targetId: key === "work" ? "captain" : "entrant", to: `${key}.pdf`, viewAs: { id: view!.id, targetId: "entrant", detail: "user" } }]);
    }
    expect((await post("/roles/create", { name: "X", description: "", permissions: [], tagDivision: null })).status).toBe(403);
    const unavailable = createApp({ db, config: { ...config, leagueBucket: null } });
    expect((await post(opens[0][0], opens[0][1], config.siteUrl, unavailable)).status).toBe(503);
    // A valid empty role cannot use the real owner's staff grant. A deleted role must not fall back to it either.
    await db.update(viewAs).set({ mode: "role", targetId: null, detail: "role:" }).where(eq(viewAs.id, view!.id));
    for (const [path, body] of opens) expect((await post(path, body)).status).toBe(404);
    await db.update(viewAs).set({ roleId: "deleted" }).where(eq(viewAs.id, view!.id));
    for (const [path, body] of opens) expect(await (await post(path, body)).json()).toMatchObject({ code: "VIEW_AS_READ_ONLY" });
    expect(await db.$count(accessLog)).toBe(4); // view start + three opens, nothing for refusals or unavailable signing
  } finally { await database.drop(); }
});
