import { boolean, doublePrecision, pgTable, text } from "drizzle-orm/pg-core";
import { convexIndex, jsonObject, oneOf, searchIndex, system } from "./convex";
import { institutionKinds } from "./members";

// Tech League: teams and participants, payments with their webhook events and log, works, registration documents and
// withdrawals. gdgoc-web convex/schema.ts as of 10 December 2026; the comments there explain each field.

export const leagueTracks = ["software", "uiux", "business"] as const;
export const leagueWaves = ["early", "regular", "extension"] as const;
export const leaguePaymentStatuses = ["claimed", "pending", "paid", "expired", "failed"] as const;
export const leaguePaymentMethods = ["qris", "va", "transfer"] as const;
export const leaguePaymentVias = ["webhook", "poll", "staff"] as const;
export const leaguePaymentOutcomes = ["received", "paid", "unconfirmed", "mismatch", "unmatched", "ignored"] as const;
export const leaguePaymentLogKinds = [
  "locked", "claimed", "created", "failed", "timedOut", "webhook", "paid", "expired", "markedPaid", "payByExtended", "withdrawn",
] as const;
export const leaguePaymentLogActors = ["captain", "staff", "ngonlenin", "system"] as const;
export const leaguePaymentLogSources = ["captain", "staff", "api", "webhook", "poll", "backfill"] as const;
export const leaguePaymentProblems = ["failed", "mismatch", "unmatched", "twice"] as const;
export const leagueUploadStatuses = ["pending", "stored", "rejected"] as const;
export const leagueDocumentStatuses = ["pending", "stored", "rejected", "replaced"] as const;
export const leagueDocumentReviews = ["waiting", "accepted", "again"] as const;
export const leagueWithdrawalKinds = ["member", "team", "removal"] as const;
export const leagueWithdrawalStates = ["pending", "rejected", "waiting", "confirmed", "refused", "cancelled"] as const;

export type LeagueRegistrationLock = {
  wave: (typeof leagueWaves)[number]; price: number | null; payBy?: number; lockedAt: number; lockedBy: string;
  termsAcceptedAt: number; guidebookAccepted?: boolean;
};
export type LeagueWorkLinks = { field: string; url: string }[];
export type LeagueWorkFiles = { field: string; uploadId: string }[];
export type LeagueAttempt = {
  links: LeagueWorkLinks; files: LeagueWorkFiles; base: number; track: typeof leagueTracks[number];
  submittedBy: string; submittedAt: number; guidebookAccepted: boolean;
};
export type LeagueHandoff = LeagueAttempt & {
  fallbacks?: LeagueAttempt[];
  refused?: LeagueAttempt & { error: string };
  error?: string;
};

export const leagueTeams = pgTable("league_teams", {
  ...system("leagueTeams"),
  handoff: jsonObject().$type<LeagueHandoff>(),
  season: text().notNull(),
  name: text().notNull(),
  track: text({ enum: leagueTracks }).notNull(),
  code: text().notNull(),
  inviteToken: text().notNull(),
  captainId: text(),
  submittedAt: doublePrecision(),
  createdBy: text().notNull(),
  createdAt: doublePrecision().notNull(),
  updatedAt: doublePrecision().notNull(),
  withdrawnAt: doublePrecision(),
  registration: jsonObject().$type<{ paid: boolean; importedAt: number; importedBy: string }>(),
  registrationLock: jsonObject().$type<LeagueRegistrationLock>(),
}, (t) => [
  convexIndex("league_teams", "by_code", t, t.code),
  convexIndex("league_teams", "by_invite", t, t.inviteToken),
  convexIndex("league_teams", "by_season", t, t.season),
  oneOf("league_teams", t.track, leagueTracks),
]);

export const leagueTeamMembers = pgTable("league_team_members", {
  ...system("leagueTeamMembers"),
  teamId: text().notNull(),
  season: text().notNull(),
  ownerId: text().notNull(),
  joinedAt: doublePrecision().notNull(),
}, (t) => [
  convexIndex("league_team_members", "by_team", t, t.teamId, t.joinedAt),
  convexIndex("league_team_members", "by_owner", t, t.ownerId, t.season),
  convexIndex("league_team_members", "by_season", t, t.season),
]);

export const leagueParticipants = pgTable("league_participants", {
  ...system("leagueParticipants"),
  ownerId: text().notNull(),
  season: text().notNull(),
  fullName: text().notNull(),
  institutionKind: text({ enum: institutionKinds }).notNull(),
  campus: text().notNull(),
  studyProgram: text().notNull(),
  completedAt: doublePrecision().notNull(),
  updatedAt: doublePrecision().notNull(),
  removal: jsonObject().$type<{ teamName: string; captainName: string; at: number }>(),
}, (t) => [
  convexIndex("league_participants", "by_owner", t, t.ownerId, t.season),
  // Convex filtered this search by season; the season is a plain condition beside the text match.
  searchIndex("league_participants", "search_name", t.fullName),
  oneOf("league_participants", t.institutionKind, institutionKinds),
]);

export const leaguePayments = pgTable("league_payments", {
  ...system("leaguePayments"),
  teamId: text().notNull(),
  season: text().notNull(),
  reference: text().notNull(),
  status: text({ enum: leaguePaymentStatuses }).notNull(),
  method: text({ enum: leaguePaymentMethods }).notNull(),
  bank: text(),
  amount: doublePrecision().notNull(),
  price: doublePrecision(),
  fee: doublePrecision(),
  wave: text({ enum: leagueWaves }).notNull(),
  paymentTransactionId: text(),
  qrCode: text(),
  vaNumber: text(),
  paymentUrl: text(),
  expiresAt: doublePrecision(),
  startedBy: text().notNull(),
  createdAt: doublePrecision().notNull(),
  updatedAt: doublePrecision().notNull(),
  checkedAt: doublePrecision(),
  error: text(),
  paidAt: doublePrecision(),
  confirmedVia: text({ enum: leaguePaymentVias }),
  confirmedBy: text(),
  reason: text(),
}, (t) => [
  convexIndex("league_payments", "by_team", t, t.teamId, t.createdAt),
  convexIndex("league_payments", "by_transaction", t, t.paymentTransactionId),
  convexIndex("league_payments", "by_reference", t, t.reference),
  convexIndex("league_payments", "by_status", t, t.status, t.expiresAt),
  convexIndex("league_payments", "by_season", t, t.season, t.createdAt),
  oneOf("league_payments", t.status, leaguePaymentStatuses),
  oneOf("league_payments", t.method, leaguePaymentMethods),
  oneOf("league_payments", t.wave, leagueWaves),
  oneOf("league_payments", t.confirmedVia, leaguePaymentVias),
]);

export const leaguePaymentEvents = pgTable("league_payment_events", {
  ...system("leaguePaymentEvents"),
  paymentTransactionId: text().notNull(),
  receivedAt: doublePrecision().notNull(),
  outcome: text({ enum: leaguePaymentOutcomes }).notNull(),
  paymentId: text(),
  amount: doublePrecision(),
  paidAt: doublePrecision(),
  orderId: text(),
  readStatus: text(),
  readAmount: doublePrecision(),
}, (t) => [
  convexIndex("league_payment_events", "by_transaction", t, t.paymentTransactionId),
  convexIndex("league_payment_events", "by_outcome", t, t.outcome, t.receivedAt),
  oneOf("league_payment_events", t.outcome, leaguePaymentOutcomes),
]);

export const leaguePaymentLog = pgTable("league_payment_log", {
  ...system("leaguePaymentLog"),
  season: text().notNull(),
  teamId: text(),
  paymentId: text(),
  kind: text({ enum: leaguePaymentLogKinds }).notNull(),
  at: doublePrecision().notNull(),
  actor: text({ enum: leaguePaymentLogActors }).notNull(),
  actorId: text(),
  source: text({ enum: leaguePaymentLogSources }).notNull(),
  statusBefore: text({ enum: leaguePaymentStatuses }),
  statusAfter: text({ enum: leaguePaymentStatuses }),
  amount: doublePrecision(),
  price: doublePrecision(),
  fee: doublePrecision(),
  amountRead: doublePrecision(),
  readStatus: text(),
  method: text({ enum: leaguePaymentMethods }),
  bank: text(),
  wave: text({ enum: leagueWaves }),
  reference: text(),
  transactionId: text(),
  requestId: text(),
  vaNumber: text(),
  expiresAt: doublePrecision(),
  payBy: doublePrecision(),
  payByBefore: doublePrecision(),
  reason: text(),
  webhookOutcome: text({ enum: [...leaguePaymentOutcomes, "duplicate"] }),
  problem: text({ enum: leaguePaymentProblems }),
  rebuilt: boolean().notNull(),
  key: text(),
}, (t) => [
  convexIndex("league_payment_log", "by_team", t, t.teamId, t.at),
  convexIndex("league_payment_log", "by_season", t, t.season, t.at),
  convexIndex("league_payment_log", "by_kind", t, t.season, t.kind, t.at),
  convexIndex("league_payment_log", "by_payment", t, t.paymentId, t.at),
  convexIndex("league_payment_log", "by_key", t, t.key),
  convexIndex("league_payment_log", "by_transaction", t, t.transactionId),
  oneOf("league_payment_log", t.kind, leaguePaymentLogKinds),
  oneOf("league_payment_log", t.actor, leaguePaymentLogActors),
  oneOf("league_payment_log", t.source, leaguePaymentLogSources),
  oneOf("league_payment_log", t.statusBefore, leaguePaymentStatuses),
  oneOf("league_payment_log", t.statusAfter, leaguePaymentStatuses),
  oneOf("league_payment_log", t.method, leaguePaymentMethods),
  oneOf("league_payment_log", t.wave, leagueWaves),
  oneOf("league_payment_log", t.webhookOutcome, [...leaguePaymentOutcomes, "duplicate"]),
  oneOf("league_payment_log", t.problem, leaguePaymentProblems),
]);

export const leaguePaymentLogTeams = pgTable("league_payment_log_teams", {
  ...system("leaguePaymentLogTeams"),
  teamId: text().notNull(),
  season: text().notNull(),
  events: doublePrecision().notNull(),
  kinds: jsonObject().notNull().$type<Record<string, number>>(),
  attempts: doublePrecision().notNull(),
  paid: doublePrecision().notNull(),
  paidAt: doublePrecision(),
  status: text({ enum: [...leaguePaymentStatuses, "none"] }).notNull(),
  amount: doublePrecision(),
  failures: doublePrecision().notNull(),
  mismatches: doublePrecision().notNull(),
  firstAt: doublePrecision().notNull(),
  lastAt: doublePrecision().notNull(),
  lastKind: text({ enum: leaguePaymentLogKinds }).notNull(),
}, (t) => [
  convexIndex("league_payment_log_teams", "by_team", t, t.teamId),
  convexIndex("league_payment_log_teams", "by_season", t, t.season, t.lastAt),
  oneOf("league_payment_log_teams", t.status, [...leaguePaymentStatuses, "none"]),
  oneOf("league_payment_log_teams", t.lastKind, leaguePaymentLogKinds),
]);

export const leagueSubmissions = pgTable("league_submissions", {
  ...system("leagueSubmissions"),
  teamId: text().notNull(),
  season: text().notNull(),
  revision: doublePrecision().notNull(),
  links: jsonObject().notNull().$type<LeagueWorkLinks>(),
  files: jsonObject().notNull().$type<LeagueWorkFiles>(),
  updatedAt: doublePrecision().notNull(),
  updatedBy: text().notNull(),
}, (t) => [convexIndex("league_submissions", "by_team", t, t.teamId)]);

export const leagueSubmissionVersions = pgTable("league_submission_versions", {
  ...system("leagueSubmissionVersions"),
  teamId: text().notNull(),
  season: text().notNull(),
  track: text({ enum: leagueTracks }).notNull(),
  version: doublePrecision().notNull(),
  draftRevision: doublePrecision().notNull(),
  receipt: text().notNull(),
  links: jsonObject().notNull().$type<LeagueWorkLinks>(),
  files: jsonObject().notNull().$type<LeagueWorkFiles>(),
  submittedAt: doublePrecision().notNull(),
  submittedBy: text().notNull(),
  guidebookAccepted: boolean().notNull(),
}, (t) => [
  convexIndex("league_submission_versions", "by_team", t, t.teamId, t.version),
  convexIndex("league_submission_versions", "by_season", t, t.season, t.submittedAt),
  oneOf("league_submission_versions", t.track, leagueTracks),
]);

export const leagueUploads = pgTable("league_uploads", {
  ...system("leagueUploads"),
  requestId: text(),
  teamId: text().notNull(),
  season: text().notNull(),
  field: text().notNull(),
  format: text().notNull(),
  key: text().notNull(),
  name: text().notNull(),
  type: text().notNull(),
  size: doublePrecision().notNull(),
  status: text({ enum: leagueUploadStatuses }).notNull(),
  sha256: text(),
  error: text(),
  createdBy: text().notNull(),
  createdAt: doublePrecision().notNull(),
  checkedAt: doublePrecision(),
}, (t) => [
  convexIndex("league_uploads", "by_team", t, t.teamId, t.createdAt),
  oneOf("league_uploads", t.status, leagueUploadStatuses),
]);

export const leagueDocuments = pgTable("league_documents", {
  ...system("leagueDocuments"),
  teamId: text().notNull(),
  season: text().notNull(),
  ownerId: text().notNull(),
  kind: text().notNull(),
  format: text().notNull(),
  key: text().notNull(),
  name: text().notNull(),
  type: text().notNull(),
  size: doublePrecision().notNull(),
  status: text({ enum: leagueDocumentStatuses }).notNull(),
  sha256: text(),
  error: text(),
  review: text({ enum: leagueDocumentReviews }),
  reason: text(),
  reviewedBy: text(),
  reviewedAt: doublePrecision(),
  createdBy: text().notNull(),
  createdAt: doublePrecision().notNull(),
  checkedAt: doublePrecision(),
}, (t) => [
  convexIndex("league_documents", "by_team", t, t.teamId, t.createdAt),
  convexIndex("league_documents", "by_review", t, t.season, t.review, t.checkedAt),
  oneOf("league_documents", t.status, leagueDocumentStatuses),
  oneOf("league_documents", t.review, leagueDocumentReviews),
]);

export const leagueWithdrawals = pgTable("league_withdrawals", {
  ...system("leagueWithdrawals"),
  teamId: text().notNull(),
  season: text().notNull(),
  ownerId: text().notNull(),
  kind: text({ enum: leagueWithdrawalKinds }).notNull(),
  key: text().notNull(),
  name: text().notNull(),
  size: doublePrecision().notNull(),
  targetId: text(),
  captainReason: text(),
  state: text({ enum: leagueWithdrawalStates }).notNull(),
  sha256: text(),
  error: text(),
  reason: text(),
  decidedBy: text(),
  decidedAt: doublePrecision(),
  createdAt: doublePrecision().notNull(),
  checkedAt: doublePrecision(),
}, (t) => [
  convexIndex("league_withdrawals", "by_team", t, t.teamId, t.createdAt),
  convexIndex("league_withdrawals", "by_state", t, t.season, t.state, t.createdAt),
  oneOf("league_withdrawals", t.kind, leagueWithdrawalKinds),
  oneOf("league_withdrawals", t.state, leagueWithdrawalStates),
]);
