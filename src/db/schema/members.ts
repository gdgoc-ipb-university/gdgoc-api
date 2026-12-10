import { boolean, doublePrecision, jsonb, pgTable, text } from "drizzle-orm/pg-core";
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
  ...system,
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
  ...system,
  counts: jsonb().notNull().$type<{ key: string; count: number }[]>(),
  rebuiltAt: doublePrecision().notNull(),
});

export const memberOprec = pgTable("member_oprec", {
  ...system,
  open: boolean().notNull(),
  message: text(),
  updatedBy: text().notNull(),
  updatedAt: doublePrecision().notNull(),
});

export const memberCards = pgTable("member_cards", {
  ...system,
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
  ...system,
  period: text().notNull(),
  issued: doublePrecision().notNull(),
}, (t) => [convexIndex("card_counters", "by_period", t, t.period)]);
