import { expect, it } from "bun:test";
import { serializeSignedCookie } from "better-call";
import { eq } from "drizzle-orm";
import { testConfig } from "../../../test/config";
import { testDatabase } from "../../../test/db";
import { createApp } from "../../app";
import { authSession, authUser } from "../../db/schema/auth";
import { accessLog, memberProfiles, roles, viewAs } from "../../db/schema/members";
import { runMutation } from "../../functions";
import { seedRoles } from "./seed";

it("keeps a viewing session read-only without locking the account's other session", async () => {
  const database = await testDatabase();
  try {
    const { db } = database;
    const config = testConfig({ APPRECIATION_ADMIN_EMAILS: "owner@example.org" });
    const app = createApp({ db, config });
    const now = new Date();
    await db.insert(authUser).values({ id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true, createdAt: now, updatedAt: now });
    await db.insert(memberProfiles).values({ ownerId: "owner", fullName: "Owner", campus: "IPB", studyProgram: "TI", nextStep: 6, completedAt: 1, revision: 1, updatedAt: 1 });
    await db.insert(authSession).values(["viewing", "other"].map((id) => ({ id, userId: "owner", token: id, createdAt: now, updatedAt: now, expiresAt: new Date(now.getTime() + 86_400_000) })));
    await db.insert(viewAs).values({ sessionId: "viewing", actorId: "owner", mode: "role", reason: "Review member access", detail: "role:", startedAt: now.getTime(), expiresAt: now.getTime() + 900_000 });

    async function post(session: string, path: string, body: object) {
      const signed = await serializeSignedCookie("better-auth.session_token", session, config.betterAuthSecret);
      return app.handle(new Request(`${config.siteUrl}${path}`, { method: "POST", headers: {
        origin: config.siteUrl, cookie: signed.split(";")[0]!, "content-type": "application/json",
      }, body: JSON.stringify(body) }));
    }
    const role = { name: "Volunteer", permissions: [], description: "", tagDivision: null };
    const refusal = { code: "VIEW_AS_READ_ONLY", message: "Hanya baca: kamu sedang melihat situs sebagai orang lain. Tekan “Selesai” di atas untuk kembali ke akunmu." };
    const read = await post("viewing", "/auth/viewer", {});
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ id: "owner", owner: false });
    const blocked = await post("viewing", "/roles/create", role);
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toEqual(refusal);
    const clock = await post("viewing", "/leaguePayments/clock", {});
    expect(clock.status).toBe(403);
    expect(await clock.json()).toEqual(refusal);
    const before = Date.now();
    const otherClock = await post("other", "/leaguePayments/clock", {});
    const timestamp = await otherClock.json() as number;
    expect(otherClock.status).toBe(200);
    expect(timestamp).toBeGreaterThanOrEqual(before);
    expect(timestamp).toBeLessThanOrEqual(Date.now());

    // Losing the target makes reads show the real owner again, but doesn't end the session's write lock.
    await db.update(viewAs).set({ roleId: "deleted" }).where(eq(viewAs.sessionId, "viewing"));
    expect(await (await post("viewing", "/auth/viewer", {})).json()).toMatchObject({ owner: true });
    expect(await (await post("viewing", "/roles/create", role)).json()).toEqual(refusal);
    await expect(runMutation({ db, config }, { subject: "owner", sessionId: "viewing" }, seedRoles, {})).rejects.toMatchObject({ code: "VIEW_AS_READ_ONLY" });
    expect(await db.select().from(roles)).toEqual([]);
    expect(await db.select().from(accessLog)).toEqual([]);

    expect((await post("other", "/roles/create", role)).status).toBe(200);
    await db.update(viewAs).set({ expiresAt: Date.now() }).where(eq(viewAs.sessionId, "viewing"));
    expect((await post("viewing", "/roles/create", { ...role, name: "Helper" })).status).toBe(200);
    expect(await db.select({ to: accessLog.to, actor: accessLog.actorId }).from(accessLog).orderBy(accessLog.to)).toEqual([
      { to: "Helper", actor: "owner" }, { to: "Volunteer", actor: "owner" },
    ]);
  } finally {
    await database.drop();
  }
});
