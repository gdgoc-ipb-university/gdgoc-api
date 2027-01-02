import { boolean, doublePrecision, index, jsonb, pgTable, text } from "drizzle-orm/pg-core";
import { convexIndex, oneOf, searchIndex, system } from "./convex";

// Members, access, roles, "Lihat sebagai", the logs and member cards: gdgoc-web convex/schema.ts as of 10 December 2026.
// The comments there explain each field; they are not repeated here.

export const memberTypes = ["member", "core", "bod"] as const;
export const institutionKinds = ["campus", "school"] as const;
export const viewAsModes = ["user", "role"] as const;
export const accessChanges = [
  "role", "reviewer", "active", "memberType", "assignmentReviewer", "deleted", "tagConfirmed", "tagSelfChanged",
  "enrolmentRole", "enrolmentStatus", "enrolmentEmail", "card", "gatheringHelper", "techSupportHandler", "photo",
  "cohortMentor", "cardIssued", "profile", "memberOprec", "memberOprecMessage", "leaguePaid", "leaguePaymentsExport",
  "leaguePayBy", "leagueFileDownload", "leagueDocumentReviewer", "leagueDocumentReview", "leagueDocumentDownload",
  "leagueWithdrawalDecision", "leagueWithdrawalDownload", "gogoModerator", "roleCreated", "roleUpdated", "roleDeleted",
  "roleAssigned", "roleRemoved", "viewAsStarted", "viewAsEnded",
] as const;

export const memberProfiles = pgTable("member_profiles", {
  ...system("memberProfiles"),
  ownerId: text().notNull(),
  fullName: text().notNull(),
  campus: text().notNull(),
  studyProgram: text().notNull(),
  nextStep: doublePrecision().notNull().$type<1 | 2 | 3 | 4 | 5 | 6>(),
  institutionKind: text({ enum: institutionKinds }),
  instagram: text(),
  instagramChangedAt: doublePrecision(),
  revision: doublePrecision().notNull(),
  updatedAt: doublePrecision().notNull(),
  completedAt: doublePrecision(),
  memberType: text({ enum: memberTypes }),
  division: text(),
  deactivatedAt: doublePrecision(),
  accessUpdatedBy: text(),
  tagConfirmedAt: doublePrecision(),
  tagConfirmedBy: text(),
  photoStorageId: text(),
  photoUploadedAt: doublePrecision(),
  joinedVia: text({ enum: ["league"] }),
}, (t) => [
  convexIndex("member_profiles", "by_owner", t, t.ownerId),
  convexIndex("member_profiles", "by_completed", t, t.completedAt),
  convexIndex("member_profiles", "by_photo", t, t.photoStorageId),
  convexIndex("member_profiles", "by_division", t, t.division),
  searchIndex("member_profiles", "search_name", t.fullName),
  oneOf("member_profiles", t.nextStep, [1, 2, 3, 4, 5, 6]),
  oneOf("member_profiles", t.institutionKind, institutionKinds),
  oneOf("member_profiles", t.memberType, memberTypes),
  oneOf("member_profiles", t.joinedVia, ["league"]),
]);

export const memberStats = pgTable("member_stats", {
  ...system("memberStats"),
  counts: jsonb().notNull().$type<{ key: string; count: number }[]>(),
  rebuiltAt: doublePrecision().notNull(),
});

export const memberOprec = pgTable("member_oprec", {
  ...system("memberOprec"),
  open: boolean().notNull(),
  message: text(),
  updatedBy: text().notNull(),
  updatedAt: doublePrecision().notNull(),
});

export const roles = pgTable("roles", {
  ...system("roles"),
  name: text().notNull(),
  description: text().notNull(),
  permissions: text().array().notNull(),
  tagDivision: text(),
  system: text(),
  updatedAt: doublePrecision().notNull(),
  updatedBy: text().notNull(),
}, (t) => [
  convexIndex("roles", "by_system", t, t.system),
  convexIndex("roles", "by_tag_division", t, t.tagDivision),
]);

export const roleAssignments = pgTable("role_assignments", {
  ...system("roleAssignments"),
  ownerId: text().notNull(),
  roleId: text().notNull(),
  assignedBy: text().notNull(),
  assignedAt: doublePrecision().notNull(),
}, (t) => [
  convexIndex("role_assignments", "by_owner", t, t.ownerId, t.roleId),
  convexIndex("role_assignments", "by_role", t, t.roleId),
]);

export const viewAs = pgTable("view_as", {
  ...system("viewAs"),
  sessionId: text().notNull(),
  actorId: text().notNull(),
  mode: text({ enum: viewAsModes }).notNull(),
  targetId: text(),
  roleId: text(),
  detail: text().notNull(),
  reason: text().notNull(),
  startedAt: doublePrecision().notNull(),
  expiresAt: doublePrecision().notNull(),
}, (t) => [
  convexIndex("view_as", "by_session", t, t.sessionId),
  index("view_as_due").on(t.expiresAt, t.id),
  oneOf("view_as", t.mode, viewAsModes),
]);

export const accessLog = pgTable("access_log", {
  ...system("accessLog"),
  at: doublePrecision().notNull(),
  actorId: text().notNull(),
  targetId: text().notNull(),
  change: text({ enum: accessChanges }).notNull(),
  from: text().notNull(),
  to: text().notNull(),
  assignmentId: text(),
  cohortId: text(),
  enrolmentId: text(),
  gatheringId: text(),
  roleId: text(),
  detail: text(),
  viewAs: jsonb().$type<{ id: string; targetId: string; detail: string }>(),
}, (t) => [
  convexIndex("access_log", "by_at", t, t.at),
  convexIndex("access_log", "by_target", t, t.targetId, t.at),
  oneOf("access_log", t.change, accessChanges),
]);

export const incidentAlerts = pgTable("incident_alerts", {
  ...system("incidentAlerts"),
  key: text().notNull(),
  lastPostedAt: doublePrecision().notNull(),
  suppressed: doublePrecision().notNull(),
  ips: text().array(),
}, (t) => [convexIndex("incident_alerts", "by_key", t, t.key)]);

/** How many rows of each kind went with a deleted account; the optional kinds were added later, so older rows lack them. */
export type AccountDeletionCounts = {
  appreciations: number; appreciationReviews: number; submissions: number; submissionReviews: number; files: number;
  gameRuns: number; gameBests: number; reviewerGrants: number; sessions: number; accounts: number;
  enrolments?: number; mentorGrants?: number; cards?: number; checkIns?: number; helperGrants?: number;
  techSupportRequests?: number; photos?: number; leagueTeams?: number; flagSolves?: number; flagAttempts?: number; tutorialOpens?: number;
  discordLinks?: number; leagueParticipants?: number; roleAssignments?: number;
};

export const accountDeletions = pgTable("account_deletions", {
  ...system("accountDeletions"),
  deletedAt: doublePrecision().notNull(),
  deletedBy: text().notNull(),
  counts: jsonb().notNull().$type<AccountDeletionCounts>(),
}, (t) => [convexIndex("account_deletions", "by_deleted", t, t.deletedAt)]);

export const memberCards = pgTable("member_cards", {
  ...system("memberCards"),
  ownerId: text().notNull(),
  period: text().notNull(),
  number: text().notNull(),
  token: text().notNull(),
  issuedAt: doublePrecision().notNull(),
  reissuedAt: doublePrecision(),
  revokedAt: doublePrecision(),
  revokedBy: text(),
}, (t) => [
  convexIndex("member_cards", "by_owner", t, t.ownerId),
  convexIndex("member_cards", "by_token", t, t.token),
  convexIndex("member_cards", "by_number", t, t.number),
]);

export const cardCounters = pgTable("card_counters", {
  ...system("cardCounters"),
  period: text().notNull(),
  issued: doublePrecision().notNull(),
}, (t) => [convexIndex("card_counters", "by_period", t, t.period)]);
