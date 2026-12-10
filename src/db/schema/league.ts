import { boolean, doublePrecision, jsonb, pgTable, text } from "drizzle-orm/pg-core";
import { convexIndex, oneOf, searchIndex, system } from "./convex";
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

export const leagueTeams = pgTable("league_teams", {
  ...system,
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
  registration: jsonb().$type<{ paid: boolean; importedAt: number; importedBy: string }>(),
  registrationLock: jsonb().$type<LeagueRegistrationLock>(),
}, (t) => [
  convexIndex("league_teams", "by_code", t, t.code),
  convexIndex("league_teams", "by_invite", t, t.inviteToken),
  convexIndex("league_teams", "by_season", t, t.season),
  oneOf("league_teams", t.track, leagueTracks),
]);

export const leagueTeamMembers = pgTable("league_team_members", {
  ...system,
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
  ...system,
  ownerId: text().notNull(),
  season: text().notNull(),
  fullName: text().notNull(),
  institutionKind: text({ enum: institutionKinds }).notNull(),
  campus: text().notNull(),
  studyProgram: text().notNull(),
  completedAt: doublePrecision().notNull(),
  updatedAt: doublePrecision().notNull(),
  removal: jsonb().$type<{ teamName: string; captainName: string; at: number }>(),
}, (t) => [
  convexIndex("league_participants", "by_owner", t, t.ownerId, t.season),
  // Convex filtered this search by season; the season is a plain condition beside the text match.
  searchIndex("league_participants", "search_name", t.fullName),
  oneOf("league_participants", t.institutionKind, institutionKinds),
]);

