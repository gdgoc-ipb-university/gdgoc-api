// Port of convex/access.test.ts "access matrix" (coverage) and "permission keys (#699)", over signed HTTP: every served
// route is either keyed here or on the open list, and each keyed route answers a custom role holding only its keys and
// refuses one holding every other catalog key.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { serializeSignedCookie } from "better-call";
import type { PgBoss } from "pg-boss";
import { leagueSeason } from "../packages/shared/src/lib/league-team";
import { leagueWithdrawals, leagueDocuments, leagueTeams, leagueTeamMembers } from "./db/schema/league";
import { noLogFilters } from "../packages/shared/src/lib/league-payment-log";
import { chapterPeriod } from "../packages/shared/src/lib/chapter";
import { normalizePermissions, permissions, type Permission } from "../packages/shared/src/lib/permissions";
import { testConfig } from "../test/config";
import { type TestDatabase, testDatabase } from "../test/db";
import { type App, createApp } from "./app";
import { createBoss, createQueues } from "./jobs/worker";
import { authSession, authUser } from "./db/schema/auth";
import { memberCards, memberProfiles, roleAssignments, roles } from "./db/schema/members";
import { isServedHandler } from "./routes";

/** The key each staff route checks (#699), then any other key the narrowest working call needs. */
const KEYS: Record<string, [Permission, ...Permission[]]> = {
  ...Object.fromEntries(["list", "get", "candidates", "memberRoles", "create", "update", "remove", "assign", "unassign"].map((name) => [`roles.${name}`, ["roles.manage"]])),
  ...Object.fromEntries(["start", "targets", "target", "roles"].map((name) => [`viewAs.${name}`, ["impersonate.view"]])),
  "league.importRegistrations": ["league.manage"],
  "leagueSubmissions.staffSubmissions": ["league.view"],
  "leagueDocuments.reviewTeams": ["league.documents.review"],
  "leagueDocuments.reviewTeam": ["league.documents.review"],
  "leagueDocuments.decide": ["league.documents.review"],
  "leagueDocuments.acceptMember": ["league.documents.review"],
  "leagueWithdrawals.staffList": ["league.withdrawals.review"],
  "leagueWithdrawals.decide": ["league.withdrawals.review"],
  "leaguePaymentLog.teams": ["league.view"],
  "leaguePaymentLog.events": ["league.view"],
  "leaguePaymentLog.timeline": ["league.view"],
  "leaguePayments.staffPayments": ["league.view"],
  "leaguePayments.exportAttempts": ["league.view"],
  "leaguePayments.markPaid": ["league.manage"],
  "leaguePayments.extendPayBy": ["league.manage"],
  "leaguePayments.payByExtendable": ["league.manage"],
  "leaguePayments.extendPayByAll": ["league.manage"],
  "leaguePayments.exportPayments": ["league.manage"],
  "leagueStaff.teams": ["league.view"],
  "leagueStaff.summary": ["league.view"],
  "leagueStaff.exportTeams": ["league.view"],
  "memberOprec.panel": ["members.oprec"],
  "memberOprec.set": ["members.oprec"],
  "photos.removeFor": ["members.manage"],
  ...Object.fromEntries(["setRevoked", "printSelection", "printCards", "issueFor"].map((name) => [`cards.${name}`, ["cards.manage"]])),
  "dashboard.members": ["members.view"],
  "dashboard.stats": ["members.view"],
  "dashboard.exportMembers": ["members.export"],
  "dashboard.member": ["members.view"],
  "dashboard.accessLog": ["accessLog.view"],
  "dashboard.setActive": ["members.manage"],
  "dashboard.setMemberType": ["members.manage"],
  "dashboard.correctProfile": ["members.manage"],
  "dashboard.deleteAccount": ["members.delete"],
};

/** Other keys that open the same route, left out of the role holding "every other key". None of the served routes has one yet. */
const ALSO: Record<string, Permission[]> = {};

/** Served routes outside the matrix: open to anyone, or acting only on the caller's own data (covered in their own tests). */
const OPEN: Record<string, string> = {
  "auth.configuration": "public: whether Google sign-in is configured",
  "auth.viewer": "the signed-in account itself, or null",
  "viewAs.current": "the caller's own session's view, or null (view-lifecycle.test.ts)",
  "viewAs.stop": "ends the caller's own session's view (view-lifecycle.test.ts)",
  "league.register": "only the current team captain can register the team (registration.test.ts)",
  "league.leave": "the participant’s own team (manage.test.ts)",
  "league.handOver": "the participant’s own team (manage.test.ts)",
  "league.removeMember": "the participant’s own team (manage.test.ts)",
  "league.rotateInvite": "the participant’s own team (manage.test.ts)",
  "league.rename": "the participant’s own team (manage.test.ts)",
  "league.changeTrack": "the participant’s own team (manage.test.ts)",
  "league.maintenance": "public: the scheduled maintenance window",
  "league.opensEarly": "public: whether registration opens early",
  "league.teamsRegistered": "public: the count only",
  "league.mine": "the participant dashboard for the signed-in account",
  "league.saveProfile": "the caller's own participant profile",
  "league.invite": "a participant's preview of a supplied invitation",
  "league.create": "a participant forms their own team",
  "league.join": "a participant joins by invitation",
  "leaguePayments.pay": "only the current captain may request a code (charge.test.ts)",
  "leaguePayments.current": "only the current captain receives the latest code (charge.test.ts)",
  "leaguePayments.banks": "public list of supported banks",
  "leaguePayments.clock": "public: the server's time, for the payment step's countdown (payments.test.ts)",
  "leagueUploads.request": "participant access checked in uploads.test.ts",
  "leagueUploads.confirm": "participant access checked in uploads.test.ts",
  "leagueSubmissions.current": "participant access checked in submissions.test.ts",
  "leagueSubmissions.save": "participant access checked in submissions.test.ts",
  "leagueDocuments.current": "participant access checked in documents.test.ts",
  "leagueDocuments.request": "participant access checked in documents.test.ts",
  "leagueDocuments.confirm": "participant access checked in documents.test.ts",
  "leagueDocuments.remove": "participant access checked in documents.test.ts",
  "leagueWithdrawals.current": "participant access checked in withdrawals.test.ts",
  "leagueWithdrawals.request": "participant access checked in withdrawals.test.ts",
  "leagueWithdrawals.confirm": "participant access checked in withdrawals.test.ts",
  "leagueWithdrawals.cancel": "participant access checked in withdrawals.test.ts",
  "leagueUploads.download": "the file's own team, or a holder of league.view with a log line; during a view, as the viewed account, logged under the staff account (work-file.test.ts, view-downloads.test.ts)",
  "leagueDocuments.download": "the document's member, their captain, or a holder of league.documents.review with a log line; during a view, as the viewed account, logged under the staff account (document-file.test.ts, view-downloads.test.ts)",
  "leagueWithdrawals.download": "the one who asked, or a holder of league.withdrawals.review with a log line; during a view, as the viewed account, logged under the staff account (withdrawal-file.test.ts, view-downloads.test.ts)",
  "members.profile": "the caller's own profile, or null (members.test.ts)",
  "members.saveStep": "the caller's own onboarding (members.test.ts, oprec.test.ts)",
  "members.registerAsMember": "gives the caller's own completed profile the Member tag (members.test.ts)",
  "members.updateProfile": "the caller's own completed profile (members.test.ts)",
  "memberOprec.status": "public: whether the member oprec is open, and its message (oprec.test.ts)",
  "photos.uploadUrl": "an upload address for the caller's own photo (photos.test.ts)",
  "photos.set": "makes the caller's own upload their photo (photos.test.ts)",
  "photos.remove": "removes the caller's own photo (photos.test.ts)",
  "cards.mine": "the caller's own card (cards.test.ts)",
  "cards.ensure": "issues the caller's own card (cards.test.ts)",
  "cards.reissue": "replaces the caller's own QR (cards.test.ts)",
  "cards.verify": "public: what a scanned QR shows depends on who scans it (cards.test.ts)",
  "dashboard.viewer": "the signed-in account itself, or null (dashboard members.test.ts)",
};

const config = testConfig();
let database: TestDatabase;
let app: App;
/** Send-only, so a mutation that schedules a job answers as it does in production; nothing works the jobs. */
let boss: PgBoss;

async function lockedTeam() {
  const [{ id }] = await database.db.insert(leagueTeams).values({
    season: leagueSeason, name: "Registration", code: crypto.randomUUID(), inviteToken: crypto.randomUUID(), track: "software",
    captainId: "rania", createdBy: "rania", createdAt: 1, updatedAt: 1,
    registrationLock: { wave: "early", price: 69000, lockedBy: "rania", lockedAt: 1, payBy: Date.now(), termsAcceptedAt: 1 },
  }).returning({ id: leagueTeams.id });
  return id;
}

async function documentMember() {
  const ownerId = crypto.randomUUID();
  const [{ id: teamId }] = await database.db.insert(leagueTeams).values({
    season: leagueSeason, name: "Matrix", track: "software", code: crypto.randomUUID(), inviteToken: crypto.randomUUID(),
    captainId: ownerId, createdBy: ownerId, createdAt: 1, updatedAt: 1,
  }).returning({ id: leagueTeams.id });
  await database.db.insert(leagueTeamMembers).values({ teamId, season: leagueSeason, ownerId, joinedAt: 1 });
  return { teamId, ownerId };
}

async function withdrawalDecision() {
  const { teamId, ownerId } = await documentMember();
  const [{ id: withdrawalId }] = await database.db.insert(leagueWithdrawals).values({
    teamId, ownerId, season: leagueSeason, kind: "team", key: "test", name: "statement.pdf",
    size: 2048, state: "waiting", createdAt: 1,
  }).returning({ id: leagueWithdrawals.id });
  return { withdrawalId, decision: "refused", reason: "Statement incomplete" };
}

async function documentDecision() {
  const { teamId, ownerId } = await documentMember();
  const [{ id: documentId }] = await database.db.insert(leagueDocuments).values({
    teamId, ownerId, season: leagueSeason, kind: "pelajar", format: "jpg", key: "test", name: "ktm.jpg",
    type: "image/jpeg", size: 2048, status: "stored", review: "waiting", createdBy: ownerId, createdAt: 1,
  }).returning({ id: leagueDocuments.id });
  return { documentId, decision: "accepted" };
}
const at = new Date();
const roleFields = { description: "", updatedAt: 1, updatedBy: "test" };

/** A keyless role, so holding the route's key alone is enough to change, give or remove it (#701). */
async function throwaway(id: string) {
  await database.db.insert(roles).values({ ...roleFields, id, name: `Sementara ${id}`, permissions: [] });
  return id;
}

/** Arguments the narrowest allowed call succeeds with; a mutation's fixture is seeded once per row. */
const ARGS: Record<string, () => Promise<object>> = {
  "roles.list": async () => ({}),
  "roles.get": async () => ({ id: "humas" }),
  "roles.candidates": async () => ({ roleId: "humas", search: "Rania" }),
  "roles.memberRoles": async () => ({ ownerId: "rania" }),
  "roles.create": async () => ({ name: "Relawan", description: "", permissions: [], tagDivision: null }),
  "roles.update": async () => ({ id: await throwaway("update"), name: "Relawan acara", description: "", permissions: [], tagDivision: null }),
  "roles.remove": async () => ({ id: await throwaway("remove") }),
  "roles.assign": async () => ({ roleId: await throwaway("assign"), ownerId: "rania" }),
  "roles.unassign": async () => {
    const roleId = await throwaway("unassign");
    await database.db.insert(roleAssignments).values({ ownerId: "rania", roleId, assignedBy: "test", assignedAt: 1 });
    return { roleId, ownerId: "rania" };
  },
  "viewAs.targets": async () => ({ search: "Rania" }),
  "viewAs.target": async () => ({ ownerId: "rania" }),
  "viewAs.roles": async () => ({}),
  // The keyless member, whom a holder of impersonate.view alone may view; each row signs in with a session of its own.
  "viewAs.start": async () => ({ target: { kind: "user", ownerId: "rania" }, reason: "Tiket uji: halaman lambat" }),
  "league.importRegistrations": async () => ({ rows: [] }),
  "leagueSubmissions.staffSubmissions": async () => ({ search: "", track: "all", page: 1, pageSize: 25 }),
  "leagueDocuments.reviewTeams": async () => ({ search: "", state: "all", track: "all", page: 1, pageSize: 25 }),
  "leagueDocuments.reviewTeam": async () => ({ code: "NO-TEAM" }),
  "leagueDocuments.decide": async () => (await documentDecision()),
  "leagueDocuments.acceptMember": async () => (await documentMember()),
  "leagueWithdrawals.staffList": async () => ({ search: "", state: "all", page: 1, pageSize: 25 }),
  "leagueWithdrawals.decide": async () => (await withdrawalDecision()),
  "leaguePaymentLog.teams": async () => ({ ...noLogFilters, page: 1, pageSize: 25 }),
  "leaguePaymentLog.events": async () => ({ ...noLogFilters, page: 1, pageSize: 25 }),
  "leaguePaymentLog.timeline": async () => ({ teamId: "missing", page: 1, pageSize: 25 }),
  "leaguePayments.staffPayments": async () => ({ search: "", status: "all", page: 1, pageSize: 25 }),
  "leaguePayments.exportAttempts": async () => ({}),
  "leaguePayments.markPaid": async () => ({ teamId: await lockedTeam(), amount: 69000, reason: "Fixture" }),
  "leaguePayments.extendPayBy": async () => ({ teamId: await lockedTeam(), days: 1, reason: "Fixture" }),
  "leaguePayments.payByExtendable": async () => ({}),
  "leaguePayments.extendPayByAll": async () => ({ teamIds: [await lockedTeam()], days: 1, reason: "Fixture" }),
  "leaguePayments.exportPayments": async () => ({}),
  "leagueStaff.teams": async () => ({ search: "", track: "all", standing: "all", registration: "all", page: 1, pageSize: 20 }),
  "leagueStaff.summary": async () => ({}),
  "leagueStaff.exportTeams": async () => ({}),
  "memberOprec.panel": async () => ({}),
  "memberOprec.set": async () => ({ open: true, message: "" }),
  "photos.removeFor": async () => ({ ownerId: "rania" }),
  // A card to block, seeded once for this row.
  "cards.setRevoked": async () => {
    await database.db.insert(memberCards).values({ ownerId: "rania", period: chapterPeriod.year, number: "2627-0099", token: "matrix-card-token-00000", issuedAt: 1 });
    return { ownerId: "rania", revoked: true };
  },
  "cards.printSelection": async () => ({ selection: { kind: "picked", ownerIds: ["rania"] }, paginationOpts: { numItems: 10, cursor: null } }),
  "cards.printCards": async () => ({ ownerIds: ["rania"] }),
  "cards.issueFor": async () => ({ ownerIds: ["rania"] }),
  "dashboard.members": async () => ({ search: "", filters: {}, page: 1, pageSize: 20 }),
  "dashboard.stats": async () => ({}),
  "dashboard.exportMembers": async () => ({ paginationOpts: { numItems: 10, cursor: null } }),
  "dashboard.member": async () => ({ ownerId: "rania" }),
  "dashboard.accessLog": async () => ({ paginationOpts: { numItems: 10, cursor: null } }),
  "dashboard.setActive": async () => {
    await account("matrix-active", "Aktif Uji");
    return { ownerId: "matrix-active", active: false };
  },
  "dashboard.setMemberType": async () => {
    await account("matrix-tag", "Tag Uji");
    return { ownerId: "matrix-tag", memberType: "core", division: "Program & Development" };
  },
  "dashboard.correctProfile": async () => {
    await account("matrix-profile", "Profil Uji");
    return { ownerId: "matrix-profile", revision: 1, values: { fullName: "Profil Benar", institutionKind: "campus", campus: "IPB University", studyProgram: "Ilmu Komputer", instagram: "profil.uji" } };
  },
  "dashboard.deleteAccount": async () => {
    await account("matrix-delete", "Hapus Uji");
    return { ownerId: "matrix-delete", confirmName: "Hapus Uji" };
  },
};

async function account(id: string, name: string) {
  await database.db.insert(authUser).values({ id, email: `${id}@example.com`, name, emailVerified: true, createdAt: at, updatedAt: at });
  await database.db.insert(memberProfiles).values({
    ownerId: id, fullName: name, campus: "IPB University", studyProgram: "Ilmu Komputer", nextStep: 4, revision: 1, updatedAt: 1, completedAt: 1,
  });
}

/** A signed-in account holding one custom role with exactly these keys, stored as given; returns its session cookie. */
async function customRole(id: string, keys: string[]) {
  await account(id, id);
  await database.db.insert(authSession).values({ id, userId: id, token: id, createdAt: at, updatedAt: at, expiresAt: new Date(at.getTime() + 86_400_000) });
  await database.db.insert(roles).values({ ...roleFields, id, name: id, permissions: keys });
  await database.db.insert(roleAssignments).values({ ownerId: id, roleId: id, assignedBy: "test", assignedAt: 1 });
  return (await serializeSignedCookie("better-auth.session_token", id, config.betterAuthSecret)).split(";")[0]!;
}

function post(route: string, body: object, cookie?: string) {
  const headers = new Headers({ "content-type": "application/json", origin: config.siteUrl });
  if (cookie) headers.set("cookie", cookie);
  return app.handle(new Request(`${config.siteUrl}/${route.replace(".", "/")}`, { method: "POST", headers, body: JSON.stringify(body) }));
}

beforeAll(async () => {
  database = await testDatabase();
  boss = createBoss(database.db.$client, { sendOnly: true });
  await boss.start();
  await createQueues(boss);
  app = createApp({ db: database.db, config, boss });
  await app.modules;
  await account("rania", "Rania Putri");
  await database.db.insert(roles).values({ ...roleFields, id: "humas", name: "Humas", permissions: [] });
});
afterAll(async () => {
  await boss?.stop({ graceful: false, close: false });
  await database?.drop();
});

describe("access matrix", () => {
  it("covers every served route, so a new one has to be placed in the matrix or on the open list", () => {
    const served = app.routes.filter(({ handler }) => isServedHandler(handler)).map(({ path }) => path.slice(1).replace("/", "."));
    const placed = [...Object.keys(KEYS), ...Object.keys(OPEN)];
    expect(served.filter((name) => !placed.includes(name))).toEqual([]);
    expect(placed.filter((name) => !served.includes(name))).toEqual([]);
    expect(Object.keys(KEYS).filter((name) => name in OPEN)).toEqual([]);
    expect(Object.keys(ARGS).sort()).toEqual(Object.keys(KEYS).sort());
    expect(Object.keys(ALSO).filter((name) => !(name in KEYS))).toEqual([]);
  });
});

describe("permission keys (#699)", () => {
  it.each(Object.keys(KEYS))("%s accepts a custom role with only its keys, and refuses one with every other key", async (name) => {
    const [key, ...extra] = KEYS[name]!;
    const id = name.replace(".", "-");
    const only = await customRole(`only-${id}`, normalizePermissions([key, ...extra]));
    const allBut = await customRole(`allbut-${id}`, permissions.filter((permission) => permission !== key && !ALSO[name]?.includes(permission)));
    const args = await ARGS[name]!();

    const signedOut = await post(name, args);
    expect(signedOut.status).toBe(401);
    expect(await signedOut.json()).toMatchObject({ code: "UNAUTHENTICATED" });
    // Refused first, so a mutation's arguments are still valid for the allowed call.
    const refused = await post(name, args, allBut);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "FORBIDDEN" });
    const allowed = await post(name, args, only);
    expect({ status: allowed.status, body: await allowed.json() }).toMatchObject({ status: 200 });
  });
});
