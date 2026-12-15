import { afterAll, beforeAll, beforeEach, expect, it } from "bun:test";
import { serializeSignedCookie } from "better-call";
import { desc, eq } from "drizzle-orm";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { type ApiTest, apiTest } from "../../../test/api";
import { testConfig } from "../../../test/config";
import { createApp } from "../../app";
import { authSession, authUser } from "../../db/schema/auth";
import { leagueParticipants } from "../../db/schema/league";
import { accessLog, memberProfiles, roleAssignments, roles, viewAs } from "../../db/schema/members";
import { ArgumentError } from "../../functions";
import { current, start, stop } from "./view-lifecycle";

let api: ApiTest;
const env = { APPRECIATION_ADMIN_EMAILS: "owner@example.org" };
const as = (subject: string, sessionId = subject) => api.withIdentity({ subject, sessionId });
const user = (ownerId: string) => ({ kind: "user" as const, ownerId });
const role = (roleId: string | null) => ({ kind: "role" as const, roleId });
const reason = "Tiket #12: pembayaran gagal";
const assignment = (ownerId: string, roleId: string) => ({ ownerId, roleId, assignedBy: "owner", assignedAt: 1 });
const audit = () => api.database.db.select({ actorId: accessLog.actorId, targetId: accessLog.targetId, roleId: accessLog.roleId,
  detail: accessLog.detail, change: accessLog.change, from: accessLog.from, to: accessLog.to, viewAs: accessLog.viewAs,
}).from(accessLog).orderBy(desc(accessLog.change));

beforeAll(async () => {
  api = await apiTest(env);
  const accounts = ["owner", "member", "support", "admin", "entrant", "fresh"];
  const now = new Date();
  await api.run(async db => {
    await db.insert(authUser).values(accounts.map(id => ({ id, name: `Akun ${id}`, email: `${id}@example.org`, emailVerified: true, createdAt: now, updatedAt: now })));
    await db.insert(authSession).values([...accounts, "phone"].map(id => ({ id, userId: id === "phone" ? "owner" : id, token: id,
      createdAt: now, updatedAt: now, expiresAt: new Date(now.getTime() + 86_400_000) })));
    await db.insert(memberProfiles).values(["owner", "member", "support", "admin"].map(ownerId => ({ ownerId, fullName: `Profil ${ownerId}`,
      campus: "IPB", studyProgram: "TI", nextStep: 4 as const, revision: 1, updatedAt: 1, completedAt: 1 })));
    await db.insert(leagueParticipants).values({ ownerId: "entrant", season: leagueSeason, fullName: "Bima Siswa", institutionKind: "school",
      campus: "SMA Negeri 1 Bogor", studyProgram: "IPA", completedAt: 1, updatedAt: 1 });
  });
});
beforeEach(async () => {
  await api.run(async db => {
    await db.delete(viewAs);
    await db.delete(accessLog);
    await db.delete(roleAssignments);
    await db.delete(roles);
    await db.insert(roles).values([
      { id: "support", name: "Dukungan", permissions: ["impersonate.view", "members.view"] },
      { id: "admin", name: "Admin", permissions: ["members.view", "members.manage"] },
    ].map(r => ({ ...r, description: "", updatedAt: 1, updatedBy: "owner" })));
    await db.insert(roleAssignments).values([assignment("support", "support"), assignment("admin", "admin")]);
  });
});
afterAll(async () => { await api?.database.drop(); });

it("requires a signed-in session, the view key and a permitted, existing target", async () => {
  for (const caller of [api, api.withIdentity({ subject: "owner" })]) {
    await expect(caller.mutation(start, { target: user("member"), reason })).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  }
  for (const [actor, target, message] of [
    ["admin", user("member"), "Lihat sebagai"], ["member", user("admin"), "Lihat sebagai"],
    ["owner", user("owner"), "dirimu sendiri"], ["support", user("owner"), "Tampilan pemilik tidak bisa dibuka"],
    ["support", user("admin"), "Profil admin: ia memegang izin yang tidak kamu pegang: “Kelola anggota”"],
    ["support", role("admin"), "peran “Admin”: peran ini membawa izin yang tidak kamu pegang: “Kelola anggota”"],
    ["owner", user("gone"), "tidak ditemukan"], ["owner", role("gone"), "tidak ditemukan"],
  ] as const) await expect(as(actor).mutation(start, { target, reason })).rejects.toThrow(message);
  expect(await audit()).toEqual([]);
  expect(await api.database.db.select().from(viewAs)).toEqual([]);
});

it("validates cleaned reason bounds and rejects unsupported durations", async () => {
  const owner = as("owner"), target = role(null);
  await expect(owner.mutation(start, { target, reason: "  123456789\n " })).rejects.toThrow("paling sedikit 10");
  await expect(owner.mutation(start, { target, reason: "x".repeat(301) })).rejects.toThrow("paling panjang 300");
  await expect(owner.mutation(start, { target, reason, minutes: 45 as never })).rejects.toBeInstanceOf(ArgumentError);
  expect(await audit()).toEqual([]);
});

it("returns the right home and banner for each target and honors the chosen or default duration", async () => {
  const owner = as("owner");
  for (const [target, kind, name, minutes, note] of [
    [user("member"), "member", "Profil member", undefined, reason], [user("entrant"), "participant", "Bima Siswa", 15, "x".repeat(10)],
    [user("fresh"), "account", "Akun fresh", 60, "x".repeat(300)], [role("admin"), "role", "Admin", 30, reason],
    [role(null), "role", "Member tanpa peran", undefined, reason],
  ] as const) {
    const result = await owner.mutation(start, { target, reason: note, minutes });
    expect(result).toEqual({ home: kind === "participant" ? "league" : "dashboard", expiresAt: expect.any(Number) });
    expect(await owner.query(current, {})).toEqual({ mode: target.kind, kind, name, reason: note, allowed: true,
      expiresAt: result.expiresAt, startedAt: result.expiresAt - (minutes ?? 30) * 60_000 });
    expect(await owner.mutation(stop, {})).toBeNull();
  }
});

it.each([
  [user("member"), "member", null, "user"], [role("admin"), "", "admin", "role:Admin"],
] as const)("records only the winning start and a single end for concurrent requests: %j", async (target, targetId, roleId, detail) => {
  const owner = as("owner"), notes = ["  Tiket #12:\n pembayaran   gagal  ", "Cek menu   staf Admin"];
  const outcomes = await Promise.allSettled(notes.map(note => owner.mutation(start, { target, reason: note, minutes: 60 })));
  expect(outcomes.filter(r => r.status === "rejected")).toEqual([expect.objectContaining({ reason: expect.objectContaining({ code: "VIEW_AS_READ_ONLY" }) })]);
  const winner = [reason, "Cek menu staf Admin"][outcomes.findIndex(r => r.status === "fulfilled")];
  expect(await owner.query(current, {})).toMatchObject({ reason: winner, allowed: true });
  const [{ id }] = await api.database.db.select({ id: viewAs.id }).from(viewAs);
  expect(await Promise.all([owner.mutation(stop, {}), owner.mutation(stop, {})])).toEqual([null, null]);
  expect(await owner.query(current, {})).toBeNull();
  const metadata = { actorId: "owner", targetId, roleId, detail, viewAs: { id, targetId, detail } };
  expect(await audit()).toEqual([
    { ...metadata, change: "viewAsStarted", from: "60", to: winner }, { ...metadata, change: "viewAsEnded", from: "", to: "stopped" },
  ]);
});

it("hides an expired view before cleanup and retires it exactly once when a new one starts", async () => {
  const owner = as("owner"), db = api.database.db;
  await owner.mutation(start, { target: user("member"), reason });
  const [{ id }] = await db.update(viewAs).set({ expiresAt: Date.now() }).where(eq(viewAs.sessionId, "owner")).returning({ id: viewAs.id });
  expect(await owner.query(current, {})).toBeNull();
  await owner.mutation(start, { target: role(null), reason });
  expect(await owner.query(current, {})).toMatchObject({ kind: "role", allowed: true });
  expect((await audit()).filter(row => row.change === "viewAsEnded")).toEqual([expect.objectContaining({
    actorId: "owner", to: "expired", viewAs: { id, targetId: "member", detail: "user" },
  })]);
});

it.each(["target gains a key", "viewer loses the view key"])("rechecks permissions and records revocation: %s", async change => {
  const support = as("support"), target = user("member"), db = api.database.db;
  await support.mutation(start, { target, reason });
  expect(await support.query(current, {})).toMatchObject({ name: "Profil member", allowed: true });
  if (change === "target gains a key") await db.insert(roleAssignments).values(assignment("member", "admin"));
  else await db.delete(roleAssignments).where(eq(roleAssignments.ownerId, "support"));
  expect(await support.query(current, {})).toMatchObject({ name: "Profil member", allowed: false });
  await expect(support.mutation(start, { target: role(null), reason })).rejects.toMatchObject({ code: "VIEW_AS_READ_ONLY" });
  expect(await support.mutation(stop, {})).toBeNull();
  expect((await audit()).filter(row => row.change === "viewAsEnded")).toEqual([expect.objectContaining({ actorId: "support", targetId: "member", to: "revoked" })]);
});

it("requires a valid Origin to stop, and restores writes only for that signed session", async () => {
  const config = testConfig(env), app = createApp({ db: api.database.db, config });
  const cookie = async (token: string) => (await serializeSignedCookie("better-auth.session_token", token, config.betterAuthSecret)).split(";")[0]!;
  const [desktop, phone] = await Promise.all([cookie("owner"), cookie("phone")]);
  const post = (cookie: string, path: string, body: object = {}, origin: string | null = config.siteUrl) => app.handle(new Request(`${config.siteUrl}${path}`, {
    method: "POST", headers: { cookie, "content-type": "application/json", ...(origin === null ? {} : { origin }) }, body: JSON.stringify(body),
  }));
  expect((await post(desktop, "/viewAs/start", { target: user("member"), reason })).status).toBe(200);
  expect(await (await post(phone, "/viewAs/current")).json()).toBeNull();
  expect((await post(phone, "/viewAs/start", { target: role(null), reason })).status).toBe(200);
  for (const origin of [null, "https://other.example.org"]) {
    const denied = await post(desktop, "/viewAs/stop", {}, origin);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: "ORIGIN_REFUSED" });
  }
  const draft = { name: "Panitia", description: "", permissions: [], tagDivision: null };
  const blocked = async (cookie: string) => {
    const response = await post(cookie, "/roles/create", draft);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "VIEW_AS_READ_ONLY" });
  };
  await blocked(desktop);
  const ended = await post(desktop, "/viewAs/stop");
  expect(ended.status).toBe(200);
  expect(await ended.json()).toBeNull();
  expect(await (await post(desktop, "/viewAs/current")).json()).toBeNull();
  expect((await post(desktop, "/roles/create", draft)).status).toBe(200);
  await blocked(phone);
  expect(await (await post(phone, "/viewAs/current")).json()).toMatchObject({ mode: "role", allowed: true });
});
