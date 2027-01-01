// convex/access.test.ts over signed HTTP. Seeded accounts check the actual grants independently of the custom
// roles below: a route can check the right key while the wrong people hold it.
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { serializeSignedCookie } from "better-call";
import { eq } from "drizzle-orm";
import { leagueSeason } from "../packages/shared/src/lib/league-team";
import { leagueWithdrawals, leagueDocuments, leagueParticipants, leagueTeams, leagueTeamMembers } from "./db/schema/league";
import { noLogFilters } from "../packages/shared/src/lib/league-payment-log";
import { chapterPeriod } from "../packages/shared/src/lib/chapter";
import { normalizePermissions, permissions, type Permission } from "../packages/shared/src/lib/permissions";
import { account as member, giveRole } from "../test/accounts";
import { apiTest, type ApiTest } from "../test/api";
import { type App, createApp } from "./app";
import { seedRoles } from "./modules/access/seed";
import { setActive, setMemberType } from "./modules/dashboard/manage";
import { create as createTask } from "./modules/programs/assignments";
import { claimMine, seedCatalyst } from "./modules/programs/cohorts";
import { authSession, authUser } from "./db/schema/auth";
import { gogoChannels, gogoDmAudit, gogoDmConversations, gogoDmMessages, gogoFacts, gogoTeachers } from "./db/schema/gogo";
import { gameBests } from "./db/schema/bogor-run";
import { memberCards, memberProfiles, roleAssignments, roles } from "./db/schema/members";
import { emptyAppreciation } from "../packages/shared/src/lib/appreciation";
import { toJakartaInput } from "../packages/shared/src/lib/assignment";
import { catalystCohort } from "../packages/shared/src/lib/cohort";
import { appreciations, assignments, assignmentSubmissions, checkIns, cohortMentors, cohorts, enrolments, gatherings, teams, techSupportRequests } from "./db/schema/programs";
import { isServedHandler } from "./routes";

/** The key each staff route checks (#699), then any other key the narrowest working call needs. */
const KEYS: Record<string, [Permission, ...Permission[]]> = {
  ...Object.fromEntries(["list", "get", "candidates", "memberRoles", "create", "update", "remove", "assign", "unassign"].map((name) => [`roles.${name}`, ["roles.manage"]])),
  ...Object.fromEntries(["start", "targets", "target", "roles"].map((name) => [`viewAs.${name}`, ["impersonate.view"]])),
  ...Object.fromEntries(["overview", "facts", "addFact", "editFact", "pinFact", "removeFact", "channels", "saveChannel", "resetChannels", "activity", "teachers", "auditLog"].map((name) => [`gogo.${name}`, ["gogo.manage"]])),
  ...Object.fromEntries(["teacherCandidates", "allowTeacher", "removeTeacher"].map((name) => [`gogo.${name}`, ["gogo.teachers.manage"]])),
  ...Object.fromEntries(["dms", "openDm", "readDm", "dmThread", "dmAttachments", "replyDm", "handBackDm", "dmRecipients", "dmRecipient", "startDm", "dmAudit"].map((name) => [`gogo.${name}`, ["gogo.dms"]])),
  "gogo.removeDm": ["members.delete", "gogo.dms"],
  "bogorRun.setHidden": ["games.moderate"],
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
  "discordRoles.health": ["members.view"],
  "discordRoles.resync": ["discord.resync"],
  "techSupport.queue": ["techSupport.handle"],
  "techSupport.handle": ["techSupport.handle"],
  ...Object.fromEntries(["queue", "search", "history", "review"].map((name) => [`appreciations.${name}`, ["appreciations.review"]])),
  ...Object.fromEntries(["list", "create", "update", "setStatus", "remove", "setHelper", "helperOptions"].map((name) => [`gatherings.${name}`, ["gatherings.manage"]])),
  ...Object.fromEntries(["get", "absent", "exportCheckIns", "checkIn", "removeCheckIn"].map((name) => [`gatherings.${name}`, ["gatherings.manage"]])),
  "cohorts.list": ["programs.view"],
  "cohorts.create": ["programs.manage"],
  "cohorts.update": ["programs.manage"],
  "cohorts.roster": ["programs.view"],
  "cohorts.participants": ["programs.view"],
  "cohorts.exportBevy": ["members.export"],
  ...Object.fromEntries(["importRoster", "importEnrolments", "setRole", "setStatus", "setEmail"].map((name) => [`cohorts.${name}`, ["programs.manage"]])),
  "cohorts.teamList": ["programs.view"],
  ...Object.fromEntries(["createTeam", "renameTeam", "deleteTeam", "setTeam"].map((name) => [`cohorts.${name}`, ["programs.manage"]])),
  "cohorts.setMentor": ["programs.manage"],
  "cohorts.mentorOptions": ["programs.manage"],
  "flags.solves": ["assignments.review"],
  ...Object.fromEntries(["slugPreview", "create", "update", "setStatus", "remove"].map((name) => [`assignments.${name}`, ["assignments.manage"]])),
  ...Object.fromEntries(["staffList", "adminList", "setReviewer", "reviewerOptions"].map((name) => [`assignments.${name}`, ["assignments.manage"]])),
  ...Object.fromEntries(["submissions", "exportPage", "review", "requestRevision", "cancelRevision"].map((name) => [`assignments.${name}`, ["assignments.review"]])),
  "assignments.missing": ["assignments.review"],
  "assignments.missingContacts": ["assignments.review"],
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
const ALSO: Record<string, Permission[]> = {
  "assignments.staffList": ["assignments.review"],
  "assignments.adminList": ["assignments.review"],
};

/** Served routes outside the matrix: open to anyone, or acting only on the caller's own data (covered in their own tests). */
const OPEN: Record<string, string> = {
  "discord.mine": "the caller's Discord link status",
  "discord.unlink": "removes only the caller's Discord link",
  "discord.retryJoin": "retries the caller's failed server join",
  "auth.configuration": "public: whether Google sign-in is configured",
  "bogorRun.leaderboard": "public: top scores with abbreviated names",
  "bogorRun.board": "members, with separate hidden scores only for moderators (board.test.ts)",
  "bogorRun.issueRun": "public: a fresh signed seed for one run",
  "bogorRun.submitRun": "saves a verified replay for the signed-in account (scores.test.ts)",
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
  "techSupport.mine": "the member's own requests and latest contact",
  "techSupport.submit": "a member asks for help",
  "appreciations.mine": "the caller's drafts and submissions",
  "appreciations.get": "a record belonging to the caller",
  "appreciations.create": "a new draft for the caller",
  "appreciations.save": "the caller's own editable draft",
  "appreciations.submit": "the caller sends their draft for review",
  "appreciations.removeDraft": "the caller discards their unsent draft",
  "gatherings.mine": "the member's own check-ins",
  "cohorts.claimMine": "claims unlinked enrolments for the caller's verified email",
  "cohorts.myInvitation": "the invitation for the caller's verified email",
  "cohorts.myTeams": "the member's own active teams",
  "cohorts.mentoring": "the member's own mentor grants and names of active participants in those roles",
  "assignments.generateUploadUrl": "an upload for the caller's open task",
  "assignments.attachFile": "the caller's own uploaded object",
  "assignments.removeFile": "the caller's pending upload",
  "assignments.submit": "the caller's visible task and own work",
  "assignments.list": "published and closed assignments that reach the member",
  "assignments.mine": "the member's task tabs and their own work",
  "assignments.get": "the assignment audience, permitted reviewers and staff",
  "assignments.submitFlag": "active members in the assignment audience, excluding staff who can read answers",
  "assignments.openTutorial": "active members in the assignment audience, excluding staff who read the tutorial in the editor",
  "flags.board": "the Challenge board for active members",
  "assignments.reviewing": "assignments where the caller is a reviewer or cohort mentor",

  "cohorts.mine": "the caller’s active enrolments and open tasks for their role",
  "dashboard.viewer": "the signed-in account itself, or null (dashboard members.test.ts)",
};

let config: ApiTest["config"];
let database: ApiTest["database"];
let app: App;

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

const fact = { kind: "fact" as const, text: "Nongkrong rutin tiap Jumat sore di Kantin Sapta", topic: "acara", triggers: [] };
async function liveFact() {
  const [row] = await database.db.insert(gogoFacts).values({
    ...fact, source: "staff", pinned: false, version: 1, createdAt: 1, lastUsedAt: 1,
  }).returning();
  return row.id;
}

/** Someone's DM with Gogo; `opened` puts every account's open on record, which reading it further needs. */
async function matrixDm(opened = false) {
  const discordId = String(300000000000000000n + BigInt(Math.floor(Math.random() * 1e15)));
  const [row] = await database.db.insert(gogoDmConversations).values({ discordId, name: "Orang Uji", username: "uji", lastMessageAt: 1, version: 1 }).returning();
  const actors = opened ? await database.db.select({ id: authUser.id }).from(authUser) : [];
  if (actors.length) await database.db.insert(gogoDmAudit).values(actors.map(({ id }) => ({ at: Date.now(), actorId: id, action: "opened" as const, discordId })));
  return row.id;
}

/** Arguments the narrowest allowed call succeeds with; a mutation's fixture is seeded once per row. */
const gatheringValues = { title: "Kumpul member", venue: "Javano Coffee", audience: ["member" as const],
  startsAt: toJakartaInput(Date.now() - 3600000), endsAt: toJakartaInput(Date.now() + 3 * 3600000) };

async function gathering(status: "draft" | "open" = "draft") {
  const [row] = await database.db.insert(gatherings).values({
    ...gatheringValues, startsAt: 1, endsAt: 2, status, helpers: [], createdBy: "test", createdAt: 1, updatedAt: 1,
  }).returning();
  return row.id;
}

async function matrixCohort() {
  const [row] = await database.db.insert(cohorts).values({
    ...catalystCohort, slug: crypto.randomUUID(), status: "active", createdBy: "test", createdAt: 1, updatedAt: 1,
  }).returning();
  return row.id;
}

async function participant() {
  const [row] = await database.db.insert(enrolments).values({
    cohortId: await matrixCohort(), name: "Uji", email: "uji@example.com", role: "hacker", status: "active", importedBy: "test", importedAt: 1,
  }).returning();
  return row.id;
}

async function matrixTeam() {
  const [row] = await database.db.insert(teams).values({
    cohortId: await matrixCohort(), name: "Tim Satu", createdBy: "test", createdAt: 1, updatedAt: 1,
  }).returning();
  return row.id;
}

const taskValues = { title: "Bangun landing page", description: "Kerjakan.", dueAt: toJakartaInput(Date.now() + 48 * 3600000) };

async function matrixTask(reviewers: string[] = []) {
  const [row] = await database.db.insert(assignments).values({
    ...taskValues, dueAt: Date.now() + 48 * 3600000, status: reviewers.length ? "published" : "draft", reviewers,
    audience: ["member", "core", "bod"],
    revision: 0, createdBy: "test", createdAt: 1, updatedAt: 1,
  }).returning();
  return row.id;
}

async function matrixSubmission(revisionRequestedAt?: number) {
  const [row] = await database.db.insert(assignmentSubmissions).values({
    assignmentId: await matrixTask(["grader"]), ownerId: "rania", revision: 1, answer: "Tugas", submittedAt: 1, revisionRequestedAt,
  }).returning();
  return row.id;
}

async function submittedAppreciation() {
  const [post] = await database.db.insert(appreciations).values({
    ownerId: "rania", ownerName: "Rania", ownerEmail: "rania@example.com", clientId: crypto.randomUUID(),
    values: emptyAppreciation, status: "submitted", revision: 1, updatedAt: 1, submittedAt: 1,
  }).returning({ id: appreciations.id });
  return post.id;
}

type Arguments = Record<string, () => Promise<object>>;
const ARGS: Arguments = {
  "bogorRun.setHidden": async () => {
    const [entry] = await database.db.insert(gameBests).values({ ownerId: "rania", period: "all", name: "Rania P.", score: 10, achievedAt: 1, hidden: false }).returning();
    return { entryId: entry.id, hidden: true };
  },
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
  "gogo.channels": async () => ({ search: "", show: "all", keep: [], now: Date.now(), page: 1, pageSize: 10 }),
  "gogo.activity": async () => ({ days: 7 }),
  "gogo.resetChannels": async () => ({}),
  "gogo.saveChannel": async () => {
    const settings = { channelId: "1571107405788618853", reads: true, chimes: true, liveliness: "normal" as const, paused: false, pausedUntil: null };
    await database.db.insert(gogoChannels).values({ ...settings, name: "ngobrol", position: 1, envChat: true, gone: false, version: 0, updatedAt: 1 });
    return settings;
  },
  "gogo.auditLog": async () => ({ paginationOpts: { numItems: 10, cursor: null } }),
  "gogo.teachers": async () => ({ search: "", page: 1, pageSize: 10 }),
  "gogo.teacherCandidates": async () => ({ search: "an" }),
  "gogo.allowTeacher": async () => ({ discordId: "123456789012345678" }),
  "gogo.removeTeacher": async () => {
    const discordId = "223456789012345678";
    await database.db.insert(gogoTeachers).values({ discordId, allowedAt: 1, allowedBy: "staff", version: 1 });
    return { discordId };
  },
  "gogo.dms": async () => ({ page: 1, pageSize: 25 }),
  "gogo.openDm": async () => ({ id: await matrixDm() }),
  "gogo.readDm": async () => ({ id: await matrixDm(), readAt: 1 }),
  "gogo.dmThread": async () => ({ id: await matrixDm(true) }),
  "gogo.dmAttachments": async () => {
    const id = await matrixDm(true);
    const [row] = await database.db.insert(gogoDmMessages).values({ conversationId: id, discordMessageId: id, author: "person", text: "Halo", attachments: [], sentAt: 1, version: 1 }).returning();
    return { id, messageId: row.id };
  },
  "gogo.replyDm": async () => ({ id: await matrixDm(), clientId: crypto.randomUUID(), text: "Halo" }),
  "gogo.dmRecipients": async () => ({ search: "uji" }),
  "gogo.dmRecipient": async () => ({ username: "uji.contoh" }),
  // Someone with a conversation, which it opens.
  "gogo.startDm": async () => {
    const [{ discordId }] = await database.db.select().from(gogoDmConversations).where(eq(gogoDmConversations.id, await matrixDm()));
    return { discordId, clientId: crypto.randomUUID(), text: "Halo" };
  },
  "gogo.handBackDm": async () => ({ id: await matrixDm() }),
  "gogo.removeDm": async () => ({ id: await matrixDm() }),
  "gogo.dmAudit": async () => ({ paginationOpts: { numItems: 10, cursor: null } }),
  "gogo.overview": async () => ({}),
  "gogo.facts": async () => ({ search: "", filter: "all", page: 1, pageSize: 10 }),
  "gogo.addFact": async () => ({ ...fact, pinned: false }),
  "gogo.editFact": async () => ({ ...fact, id: await liveFact(), version: 1 }),
  "gogo.pinFact": async () => ({ id: await liveFact(), pinned: true }),
  "gogo.removeFact": async () => ({ id: await liveFact() }),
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
    const ownerId = "matrix-card";
    await account(ownerId, "Kartu Uji");
    await database.db.insert(memberCards).values({ ownerId, period: chapterPeriod.year, number: "2627-0099", token: "matrix-card-token-00000", issuedAt: 1 });
    return { ownerId, revoked: true };
  },
  "cards.printSelection": async () => ({ selection: { kind: "picked", ownerIds: ["rania"] }, paginationOpts: { numItems: 10, cursor: null } }),
  "cards.printCards": async () => ({ ownerIds: ["rania"] }),
  "cards.issueFor": async () => ({ ownerIds: ["rania"] }),
  "discordRoles.health": async () => ({}),
  "discordRoles.resync": async () => ({ ownerId: "rania" }),
  "techSupport.queue": async () => ({ search: "", status: "all", page: 1, pageSize: 10 }),
  "techSupport.handle": async () => {
    const [row] = await database.db.insert(techSupportRequests).values({
      ownerId: "rania", competition: "Gemastik", competitionUrl: "https://example.org", deadline: "2099-11-20",
      participation: "solo", helpKinds: ["Ideasi"], progress: "Sudah siap.", status: "new", submittedAt: 1, updatedAt: 1,
    }).returning();
    return { id: row.id, status: "matched", mentorName: "Dika", note: "" };
  },
  "appreciations.queue": async () => ({ status: "submitted", paginationOpts: { numItems: 10, cursor: null } }),
  "appreciations.search": async () => ({ status: "submitted", search: "", level: "", campus: "" }),
  "appreciations.history": async () => ({ id: await submittedAppreciation() }),
  "appreciations.review": async () => ({ id: await submittedAppreciation(), revision: 1, status: "reviewing", note: "", postUrl: "" }),
  "gatherings.list": async () => ({ search: "", status: "all", page: 1, pageSize: 25 }),
  "gatherings.create": async () => ({ values: gatheringValues }),
  "gatherings.update": async () => ({ id: await gathering(), values: gatheringValues }),
  "gatherings.setStatus": async () => ({ id: await gathering(), status: "open" }),
  "gatherings.remove": async () => ({ id: await gathering() }),
  "gatherings.setHelper": async () => ({ id: await gathering(), ownerId: "rania", helper: true }),
  "gatherings.helperOptions": async () => ({ id: await gathering(), search: "Rania" }),
  "gatherings.get": async () => ({ id: await gathering(), search: "", page: 1, pageSize: 25 }),
  "gatherings.absent": async () => ({ id: await gathering(), search: "Rania" }),
  "gatherings.exportCheckIns": async () => ({ id: await gathering() }),
  "gatherings.checkIn": async () => ({ id: await gathering("open"), ownerId: "rania" }),
  "gatherings.removeCheckIn": async () => {
    const [row] = await database.db.insert(checkIns).values({
      gatheringId: await gathering("open"), ownerId: "rania", checkedInAt: 1, checkedInBy: "test", method: "manual", outsideAudience: false,
    }).returning();
    return { id: row.id };
  },
  "cohorts.list": async () => ({}),
  "cohorts.create": async () => ({ values: catalystCohort }),
  "cohorts.update": async () => {
    const values = { ...catalystCohort, slug: "catalyst-matrix" };
    const [row] = await database.db.insert(cohorts).values({ ...values, status: "setup", createdBy: "test", createdAt: 1, updatedAt: 1 }).returning();
    return { id: row.id, values, status: "active" };
  },
  "cohorts.roster": async () => ({ slug: "catalyst-2026" }),
  "cohorts.participants": async () => ({ cohortId: await matrixCohort(), search: "", status: "all", role: "all", team: "all", page: 1, pageSize: 25 }),
  "cohorts.importRoster": async () => ({ cohortId: await matrixCohort() }),
  "cohorts.importEnrolments": async () => ({ cohortId: await matrixCohort(), rows: [{ email: "test@example.com", name: "Uji", role: "hacker" }] }),
  "cohorts.setRole": async () => ({ id: await participant(), role: "hipster" }),
  "cohorts.setStatus": async () => ({ id: await participant(), status: "withdrawn" }),
  "cohorts.setEmail": async () => ({ id: await participant(), email: "new@example.com" }),
  "cohorts.exportBevy": async () => ({ cohortId: await matrixCohort() }),
  "cohorts.teamList": async () => ({ cohortId: await matrixCohort(), page: 1, pageSize: 25 }),
  "cohorts.createTeam": async () => ({ cohortId: await matrixCohort(), name: "Tim Kopi" }),
  "cohorts.renameTeam": async () => ({ id: await matrixTeam(), name: "Tim Kopi" }),
  "cohorts.deleteTeam": async () => ({ id: await matrixTeam() }),
  "cohorts.setTeam": async () => ({ id: await participant(), teamId: null }),
  "cohorts.setMentor": async () => ({ cohortId: await matrixCohort(), role: "hacker", ownerId: "rania", mentor: true }),
  "cohorts.mentorOptions": async () => ({ cohortId: await matrixCohort(), role: "hacker", search: "Rania" }),
  "flags.solves": async () => ({ id: "example", search: "", page: 1, pageSize: 25 }),
  "assignments.slugPreview": async () => ({ slug: "tugas" }),
  "assignments.create": async () => ({ values: taskValues, publish: false }),
  "assignments.update": async () => ({ id: await matrixTask(), revision: 0, values: taskValues }),
  "assignments.setStatus": async () => ({ id: await matrixTask(), revision: 0, status: "published" }),
  "assignments.remove": async () => ({ id: await matrixTask(), revision: 0 }),
  "assignments.staffList": async () => ({ search: "", status: "all", page: 1, pageSize: 25 }),
  "assignments.adminList": async () => ({ paginationOpts: { numItems: 10, cursor: null } }),
  "assignments.setReviewer": async () => ({ id: await matrixTask(), ownerId: "rania", reviewer: true }),
  "assignments.reviewerOptions": async () => ({ id: await matrixTask(), search: "Rania" }),
  "assignments.submissions": async () => ({ id: await matrixTask(["grader"]), search: "", review: "all", page: 1, pageSize: 25 }),
  "assignments.exportPage": async () => ({ id: await matrixTask(["grader"]), paginationOpts: { numItems: 10, cursor: null } }),
  "assignments.review": async () => ({ submissionId: await matrixSubmission(), submissionRevision: 1, score: 75, feedback: "" }),
  "assignments.requestRevision": async () => ({ submissionId: await matrixSubmission(), submissionRevision: 1, note: "Tolong revisi." }),
  "assignments.cancelRevision": async () => ({ submissionId: await matrixSubmission(1) }),
  "assignments.missing": async () => ({ id: await matrixTask(["grader"]), page: 1, pageSize: 25 }),
  "assignments.missingContacts": async () => ({ id: await matrixTask(["grader"]) }),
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

// Each matrix gets its own database so a successful mutation never consumes the other matrix's fixture.
// `gogo.dmRecipient` looks for someone in the server.
const discord = { DISCORD_CLIENT_ID: "client", DISCORD_CLIENT_SECRET: "secret", DISCORD_BOT_TOKEN: "bot-token", DISCORD_GUILD_ID: "900000000000000000" };
const asked = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => Response.json([{ user: { id: "123456789012345678", username: "uji.contoh" } }]), { preconnect: fetch.preconnect }));
afterAll(() => asked.mockRestore());

async function setup(env: Record<string, string> = {}) {
  const t = await apiTest({ ...discord, ...env }, { queue: true });
  ({ database, config } = t);
  app = createApp(t.deps);
  await app.modules;
  await account("rania", "Rania Putri");
  await database.db.insert(roles).values({ ...roleFields, id: "humas", name: "Humas", permissions: [] });
  return t;
}

describe("permission keys (#699)", () => {
  beforeAll(async () => { await setup(); });
  afterAll(() => database.drop());

  it("covers every served route, so a new one has to be placed in the matrix or on the open list", () => {
    const served = app.routes.filter(({ handler }) => isServedHandler(handler)).map(({ path }) => path.slice(1).replace("/", "."));
    const placed = [...Object.keys(KEYS), ...Object.keys(OPEN)];
    expect(served.filter((name) => !placed.includes(name))).toEqual([]);
    expect(placed.filter((name) => !served.includes(name))).toEqual([]);
    expect(Object.keys(KEYS).filter((name) => name in OPEN)).toEqual([]);
    expect(Object.keys(ARGS).sort()).toEqual(Object.keys(KEYS).sort());
    expect(Object.keys(ALSO).filter((name) => !(name in KEYS))).toEqual([]);
  });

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

const MEMBERS = ["member", "mediaSelf", "media", "apresiasi", "grader", "participant", "mentor", "handler",
  "technicalSelf", "technical", "moderator", "admin", "owner"] as const;
const ROLES = ["guest", "fresh", "entrant", "inactive", ...MEMBERS] as const;
type Role = typeof ROLES[number];
const OWNER: Role[] = ["owner"];
const STAFF: Role[] = ["admin", "owner"];
const GRADERS: Role[] = ["grader", ...STAFF];
const APRESIASI: Role[] = ["apresiasi", "media", ...STAFF];
const HANDLERS: Role[] = ["handler", "technical", ...STAFF];
const GOGO: Role[] = ["moderator", ...STAFF];
const TEACHERS: Role[] = ["moderator", "owner"];
// Not the Admin role: DMs are private, and an owner adds the key to a role on purpose (gdgoc-web#929).
const DMS: Role[] = ["moderator", "owner"];
const LEAGUE: Role[] = ["entrant", "member"];

function cases(allowed: readonly Role[], ...names: string[]): [string, readonly Role[]][] {
  return names.map((name) => [name, allowed]);
}

const queries = [
  ...cases(OWNER, "dashboard.exportMembers", "dashboard.accessLog", "memberOprec.panel", "cohorts.exportBevy",
    "roles.list", "roles.get", "roles.candidates", "roles.memberRoles", "viewAs.targets", "viewAs.target", "viewAs.roles"),
  ...cases(STAFF, "dashboard.members", "dashboard.member", "dashboard.stats", "cards.printSelection", "cards.printCards",
    "assignments.adminList", "assignments.staffList", "flags.solves", "cohorts.list", "cohorts.roster", "cohorts.teamList",
    "cohorts.participants", "cohorts.importRoster", "assignments.slugPreview", "gatherings.list", "leagueStaff.teams",
    "leagueStaff.summary", "leagueStaff.exportTeams", "leaguePayments.staffPayments", "leaguePayments.exportAttempts",
    "leaguePayments.payByExtendable", "leaguePaymentLog.teams", "leaguePaymentLog.events", "leaguePaymentLog.timeline",
    "leagueSubmissions.staffSubmissions", "leagueDocuments.reviewTeams", "leagueDocuments.reviewTeam", "leagueWithdrawals.staffList",
    "gatherings.get", "gatherings.helperOptions", "assignments.reviewerOptions", "cohorts.mentorOptions", "gatherings.absent",
    "gatherings.exportCheckIns", "discordRoles.health"),
  ...cases(GOGO, "gogo.overview", "gogo.facts", "gogo.auditLog", "gogo.teachers", "gogo.channels", "gogo.activity"),
  ...cases(TEACHERS, "gogo.teacherCandidates"),
  ...cases(DMS, "gogo.dms", "gogo.dmThread", "gogo.dmRecipients", "gogo.dmAudit"),
  ...cases(GRADERS, "assignments.submissions", "assignments.exportPage", "assignments.missing", "assignments.missingContacts"),
  ...cases(APRESIASI, "appreciations.queue", "appreciations.search", "appreciations.history"),
  ...cases(HANDLERS, "techSupport.queue"),
  ...cases(MEMBERS, "assignments.list", "assignments.mine", "assignments.reviewing", "cohorts.mentoring", "cohorts.myTeams",
    "cohorts.mine", "assignments.get", "bogorRun.board", "flags.board"),
  ...cases(LEAGUE, "league.invite"),
];

const mutations = [
  ...cases(OWNER, "gogo.removeDm", "dashboard.deleteAccount", "discordRoles.resync", "memberOprec.set", "roles.create", "roles.update",
    "roles.remove", "roles.assign", "roles.unassign", "viewAs.start"),
  ...cases(STAFF, "dashboard.setActive", "dashboard.setMemberType", "dashboard.correctProfile", "assignments.create",
    "assignments.update", "assignments.setStatus", "assignments.remove", "assignments.setReviewer", "bogorRun.setHidden",
    "cards.issueFor", "cards.setRevoked", "photos.removeFor", "gatherings.create", "gatherings.update", "gatherings.setStatus",
    "gatherings.remove", "gatherings.setHelper", "gatherings.checkIn", "gatherings.removeCheckIn", "cohorts.create",
    "cohorts.importEnrolments", "cohorts.setRole", "cohorts.setStatus", "cohorts.setEmail", "cohorts.setMentor",
    "cohorts.createTeam", "cohorts.renameTeam", "cohorts.deleteTeam", "cohorts.setTeam", "cohorts.update",
    "league.importRegistrations", "leaguePayments.markPaid", "leaguePayments.exportPayments", "leaguePayments.extendPayBy",
    "leaguePayments.extendPayByAll"),
  ...cases(GRADERS, "assignments.review", "assignments.requestRevision", "assignments.cancelRevision"),
  ...cases(APRESIASI, "appreciations.review"),
  ...cases(GOGO, "gogo.addFact", "gogo.editFact", "gogo.pinFact", "gogo.removeFact", "gogo.saveChannel", "gogo.resetChannels"),
  ...cases(TEACHERS, "gogo.allowTeacher", "gogo.removeTeacher"),
  ...cases(DMS, "gogo.openDm", "gogo.readDm", "gogo.dmAttachments", "gogo.replyDm", "gogo.dmRecipient", "gogo.startDm", "gogo.handBackDm"),
  ...cases(MEMBERS.filter((role) => !STAFF.includes(role)), "assignments.submitFlag", "assignments.openTutorial"),
  ...cases(LEAGUE, "league.create"),
  ...cases(["fresh", "entrant", ...MEMBERS], "league.saveProfile"),
  ...cases(HANDLERS, "techSupport.handle"),
];

async function seededAccounts() {
  const t = await setup({ APPRECIATION_ADMIN_EMAILS: "owner@example.com", LEAGUE_TEAMS_OPEN: "true" });
  const { db } = database;
  await t.mutation(seedRoles, {});
  const cookies = new Map<Role, string>();
  const owner = await member(t, "owner@example.com");
  for (const role of ROLES) {
    if (role === "guest") continue;
    if (role !== "owner") await member(t, `${role}@example.com`, { onboarded: role !== "fresh" });
    cookies.set(role, (await serializeSignedCookie("better-auth.session_token", `t-${role}`, config.betterAuthSecret)).split(";")[0]!);
  }
  await db.delete(memberProfiles).where(eq(memberProfiles.ownerId, "entrant"));
  await db.insert(leagueParticipants).values(["entrant", "member", "inactive"].map((ownerId) => ({
    ownerId, season: leagueSeason, fullName: `Peserta ${ownerId}`, institutionKind: "campus" as const,
    campus: "IPB University", studyProgram: "Ilmu Komputer", completedAt: 1, updatedAt: 1,
  })));
  await owner.mutation(setActive, { ownerId: "inactive", active: false });
  for (const [id, system] of Object.entries({
    admin: "admin", apresiasi: "appreciationReviewer", handler: "techSupportHandler", moderator: "gogoModerator",
  })) await giveRole(t, owner, id, system);
  for (const [ownerId, division] of [["media", "Media & Creative"], ["technical", "Technical"]]) {
    await db.update(memberProfiles).set({ memberType: "core", division }).where(eq(memberProfiles.ownerId, `${ownerId}Self`));
    await owner.mutation(setMemberType, { ownerId, memberType: "core", division });
  }

  const cohortId = await t.mutation(seedCatalyst, {});
  await db.insert(enrolments).values({
    cohortId, name: "Peserta", email: "participant@example.com", role: "hacker", status: "active", importedBy: "owner", importedAt: 1,
  });
  expect(await t.withIdentity({ subject: "participant" }).mutation(claimMine, {})).toBe(1);
  await db.insert(cohortMentors).values({ cohortId, ownerId: "mentor", role: "hacker", addedBy: "owner", addedAt: 1 });
  const flag = "GDGOC{matrix}";
  const flagTask = await owner.mutation(createTask, { publish: true, values: {
    ...taskValues, audience: ["member", "core", "bod"], flag: { flag, maxPoints: "100", minPoints: "20", decrement: "10", tutorial: "Buka situsnya." },
  } });
  const [team] = await db.insert(leagueTeams).values({
    season: leagueSeason, name: "Tim Hujan", track: "software", code: "K7M2Q9XA", inviteToken: "ABCD2345",
    createdBy: "rania", captainId: "rania", createdAt: 1, updatedAt: 1,
  }).returning();
  const args: Arguments = {
    ...ARGS,
    "cohorts.create": async () => ({ values: { ...catalystCohort, slug: "intake-2027" } }),
    "cohorts.mentoring": async () => ({}),
    "cohorts.myTeams": async () => ({}),
    "cohorts.mine": async () => ({}),
    "assignments.list": async () => ({}),
    "assignments.mine": async () => ({ status: "published", page: 1, pageSize: 25 }),
    "assignments.reviewing": async () => ({}),
    "assignments.get": async () => ({ id: await matrixTask(["grader"]) }),
    "assignments.submitFlag": async () => ({ assignmentId: flagTask, flag }),
    "assignments.openTutorial": async () => ({ assignmentId: flagTask }),
    "flags.solves": async () => ({ id: flagTask, search: "", page: 1, pageSize: 25 }),
    "flags.board": async () => ({}),
    "bogorRun.board": async () => ({ period: "all" }),
    "leaguePaymentLog.timeline": async () => ({ teamId: team.id, page: 1, pageSize: 25 }),
    "leagueDocuments.reviewTeam": async () => ({ code: team.code }),
    "league.invite": async () => ({ code: team.inviteToken }),
    "league.create": async () => ({ name: "Tim Baru", track: "software" }),
    "league.saveProfile": async () => ({ fullName: "Rania Putri", institutionKind: "campus", campus: "IPB University", studyProgram: "Ilmu Komputer" }),
    "league.importRegistrations": async () => ({ rows: [{ email: "kapten@example.com", paid: true }] }),
  };
  return { cookies, args };
}

describe("access by account and grant", () => {
  let fixture: { cookies: Map<Role, string>; args: Arguments };
  beforeAll(async () => { fixture = await seededAccounts(); });
  afterAll(() => database.drop());

  async function check(name: string, role: Role, args: object, allowed: boolean) {
    const response = await post(name, args, fixture.cookies.get(role));
    const body = await response.json();
    if (allowed) {
      expect({ role, status: response.status, body }).toMatchObject({ status: 200 });
      if (name === "assignments.get") expect(body).toMatchObject({ assignment: args });
      if (name === "assignments.submitFlag") expect(body).toMatchObject({ ok: true });
      if (name === "league.invite") expect(body).toMatchObject({ name: "Tim Hujan" });
      return;
    }
    // Apresiasi allows verified accounts before onboarding, but review still requires its own key.
    const code = role === "guest" ? "UNAUTHENTICATED"
      : name.startsWith("appreciations.") ? "FORBIDDEN"
      : role === "inactive" ? "DEACTIVATED"
      : name === "league.invite" || name === "league.create" ? "PROFILE"
      : role === "fresh" || role === "entrant" ? "ONBOARDING" : "FORBIDDEN";
    expect({ role, status: response.status, body }).toMatchObject({ status: role === "guest" ? 401 : 403, body: { code } });
  }

  it.each(queries)("%s answers only its listed accounts", async (name, allowed) => {
    const args = await fixture.args[name]();
    for (const role of ROLES) await check(name, role, args, allowed.includes(role));
  });

  it.each(mutations)("%s refuses every other account before the narrowest grant succeeds", async (name, allowed) => {
    const args = await fixture.args[name]();
    for (const role of ROLES) if (!allowed.includes(role)) await check(name, role, args, false);
    await check(name, allowed[0], args, true);
    // Do not change the actor's eligibility for another row, even when tests run in a different order.
    if (name === "viewAs.start") await check("viewAs.stop", "owner", {}, true);
    if (name === "league.saveProfile") await database.db.delete(leagueParticipants).where(eq(leagueParticipants.ownerId, "fresh"));
  });
});
