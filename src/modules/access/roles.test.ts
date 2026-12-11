import { afterAll, beforeAll, expect, it } from "bun:test";
import { serializeSignedCookie } from "better-call";
import { permissions as KEYS } from "../../../packages/shared/src/lib/permissions";
import { testConfig } from "../../../test/config";
import { type TestDatabase, testDatabase } from "../../../test/db";
import { type App, createApp } from "../../app";
import { authSession, authUser } from "../../db/schema/auth";
import { memberProfiles, roleAssignments, roles } from "../../db/schema/members";

const config = testConfig();
const manage = "roles.manage";
let database: TestDatabase;
let app: App;
let url: string;

beforeAll(async () => {
  database = await testDatabase();
  const { db } = database;
  const at = new Date(), expiresAt = new Date(at.getTime() + 86_400_000);
  const accounts = [...KEYS, "all-but-manage"];
  await db.insert(authUser).values(accounts.map((key) => ({
    id: key, email: `${key}@example.com`, name: key, emailVerified: true, createdAt: at, updatedAt: at,
  })));
  await db.insert(authSession).values(accounts.map((key) => ({ id: key, userId: key, token: key, createdAt: at, updatedAt: at, expiresAt })));
  const profile = (ownerId: string) => ({ ownerId, fullName: ownerId, campus: "IPB", studyProgram: "Ilmu Komputer", nextStep: 4 as const, revision: 1, updatedAt: 1, completedAt: 1 });
  const core = { memberType: "core" as const, division: "Marketing", tagConfirmedAt: 1 };
  await db.insert(memberProfiles).values([
    ...accounts.map(profile), { ...profile("core"), ...core }, { ...profile("bod"), ...core, memberType: "bod" },
    { ...profile("elsewhere"), ...core, division: "Technology" }, { ...profile("inactive"), ...core, deactivatedAt: 2 },
    { ...profile("pending"), ...core, completedAt: null }, { ...profile("unconfirmed"), ...core, tagConfirmedAt: null },
    { ...profile("ordinary"), ...core, memberType: "member" },
  ]);
  const fields = { description: "Peran panitia", updatedAt: 123, updatedBy: "staff" };
  await db.insert(roles).values([
    ...KEYS.map((key) => ({ ...fields, id: key, name: key === manage ? "Bendahara" : `Uji ${key}`, permissions: [key] })),
    { ...fields, id: "empty", name: "Dana", permissions: [] },
    { ...fields, id: "tag", name: "Ácara", system: "events", tagDivision: core.division, permissions: ["league.view", "retired.key", "members.view"] },
  ]);
  const assignment = (ownerId: string, roleId: string) => ({ ownerId, roleId, assignedBy: "staff", assignedAt: 1 });
  await db.insert(roleAssignments).values([
    ...KEYS.map((key) => assignment(key, key)), assignment("inactive", manage), assignment("ordinary", "tag"),
    ...KEYS.filter((key) => key !== manage).map((key) => assignment("all-but-manage", key)),
  ]);
  app = createApp({ db, config }).listen({ hostname: "127.0.0.1", port: 0 });
  url = `http://127.0.0.1:${app.server!.port}/roles/`;
});
afterAll(async () => { await app?.stop(); await database?.drop(); });

async function post(endpoint: string, key?: string, body: object = {}) {
  const headers = new Headers({ "content-type": "application/json", origin: config.siteUrl });
  if (key) headers.set("cookie", (await serializeSignedCookie("better-auth.session_token", key, config.betterAuthSecret)).split(";")[0]!);
  return fetch(url + endpoint, { method: "POST", headers, body: JSON.stringify(body) });
}

it("refuses a request without a session", async () => {
  const response = await post("list");
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ code: "UNAUTHENTICATED" });
});

it("refuses a member who holds every catalog key except roles.manage", async () => {
  const response = await post("list", "all-but-manage");
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ code: "FORBIDDEN" });
});

it.each(KEYS)("checks a member holding only %s", async (key) => {
  const response = await post("list", key);
  if (key !== manage) {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "FORBIDDEN" });
    return;
  }
  expect(response.status).toBe(200);
  const rows = await response.json() as { id: string; name: string; description: string; updatedAt: number; system: boolean; tagDivision: string | null; permissions: string[]; members: number }[];
  const fields = { description: "Peran panitia", updatedAt: 123 };
  expect(rows.slice(0, 3)).toEqual([
    { ...fields, id: "tag", name: "Ácara", system: true, tagDivision: "Marketing", permissions: ["league.view", "members.view"], members: 2 },
    { ...fields, id: manage, name: "Bendahara", system: false, tagDivision: null, permissions: [manage], members: 2 },
    { ...fields, id: "empty", name: "Dana", system: false, tagDivision: null, permissions: [], members: 0 },
  ]);
  expect(rows.slice(3).map(({ id }) => id)).toEqual(KEYS.filter((key) => key !== manage).sort((a, b) => a.localeCompare(b, "id")));
});

it("allows role management with its single key and refuses it with every other key combined", async () => {
  const fields = { name: "Relawan", description: "", permissions: [], tagDivision: null };
  async function checked(endpoint: string, args: object) {
    const refused = await post(endpoint, "all-but-manage", args);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "FORBIDDEN" });
    const allowed = await post(endpoint, manage, args);
    expect(allowed.status).toBe(200);
    return allowed.json();
  }
  const id = await checked("create", fields);
  expect(typeof id).toBe("string");
  await checked("update", { id, ...fields, name: "Tim relawan" });
  const recipient = { roleId: id, ownerId: "members.view" };
  await checked("assign", recipient);
  await checked("unassign", recipient);
  await checked("remove", { id });
});

it("checks the management key on all role detail and picker routes", async () => {
  for (const [endpoint, args] of [
    ["get", { id: manage }], ["memberRoles", { ownerId: manage }], ["candidates", { roleId: manage, search: "Uji" }],
  ] as const) {
    expect((await post(endpoint, manage, args)).status).toBe(200);
    const refused = await post(endpoint, "all-but-manage", args);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "FORBIDDEN" });
  }
});
