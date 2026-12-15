import { expect, it } from "bun:test";
import { Value } from "@sinclair/typebox/value";
import { serializeSignedCookie } from "better-call";
import { testConfig } from "../test/config";
import { testDatabase } from "../test/db";
import { createApp } from "./app";
import { authSession, authUser } from "./db/schema/auth";
import { memberProfiles, viewAs } from "./db/schema/members";
import { servedFunction } from "./routes";

// Port of convex/functions.test.ts "refuses every public mutation and action but ending the view and opening a file".
// Every mutation and action served now or later is enumerated from the router, so one that skips the guard shows up here.
it("refuses every served mutation and action during a view except ending it and opening a file", async () => {
  const database = await testDatabase();
  try {
    const { db } = database;
    const config = testConfig({ APPRECIATION_ADMIN_EMAILS: "owner@example.org" });
    const app = createApp({ db, config });
    await app.modules;
    const now = new Date();
    await db.insert(authUser).values({ id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true, createdAt: now, updatedAt: now });
    await db.insert(memberProfiles).values({ ownerId: "owner", fullName: "Owner", campus: "IPB", studyProgram: "TI", nextStep: 6, completedAt: 1, revision: 1, updatedAt: 1 });
    await db.insert(authSession).values(["viewing", "other"].map((id) => ({ id, userId: "owner", token: id, createdAt: now, updatedAt: now, expiresAt: new Date(now.getTime() + 86_400_000) })));

    // Each call starts from the same state: only the viewing session has an active role view.
    async function resetView() {
      await db.delete(viewAs);
      const started = Date.now();
      await db.insert(viewAs).values({ sessionId: "viewing", actorId: "owner", mode: "role", roleId: null, reason: "Review member access", detail: "role:", startedAt: started, expiresAt: started + 900_000 });
    }
    async function post(session: string, path: string, body: unknown) {
      const signed = await serializeSignedCookie("better-auth.session_token", session, config.betterAuthSecret);
      return app.handle(new Request(`${config.siteUrl}${path}`, { method: "POST", headers: {
        origin: config.siteUrl, cookie: signed.split(";")[0]!, "content-type": "application/json",
      }, body: JSON.stringify(body) }));
    }
    async function code(response: Response) {
      const answer = await response.json().catch(() => null) as { code?: unknown } | null;
      return `${response.status} ${typeof answer?.code === "string" ? answer.code : ""}`;
    }

    const mutations = app.routes.flatMap(({ method, path, handler }) => {
      const fn = servedFunction(handler);
      return fn?.kind === "mutation" || fn?.kind === "action" ? [{ route: `${method} ${path}`, path, args: fn.args }] : [];
    });
    const allowed = [
      "POST /leagueDocuments/download", "POST /leagueUploads/download", "POST /leagueWithdrawals/download", "POST /viewAs/stop",
    ];
    expect(mutations.some(({ route }) => !allowed.includes(route))).toBe(true);

    const notRefused: string[] = [];
    const refusedElsewhere: string[] = [];
    for (const { route, path, args } of mutations) {
      const body = Value.Create(args);
      // A body the validator rejects would end in 400 before the guard and hide the result.
      expect({ route, valid: Value.Check(args, body) }).toEqual({ route, valid: true });
      await resetView();
      const viewing = await code(await post("viewing", path, body));
      expect({ route, status: viewing }).not.toMatchObject({ status: "400 INVALID_ARGUMENT" });
      if (viewing !== "403 VIEW_AS_READ_ONLY") notRefused.push(route);
      await resetView();
      if (await code(await post("other", path, body)) === "403 VIEW_AS_READ_ONLY") refusedElsewhere.push(route);
    }
    expect(notRefused.sort()).toEqual(allowed);
    expect(refusedElsewhere).toEqual([]);
  } finally {
    await database.drop();
  }
});
