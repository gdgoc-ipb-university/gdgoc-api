import { boolean, doublePrecision, jsonb, pgTable, text } from "drizzle-orm/pg-core";
import { convexIndex, everyOf, oneOf, system } from "./convex";
import { memberTypes } from "./members";

// Apresiasi, assignments and their reviews and files, Challenge (flag tasks), cohorts, gatherings and Tech Support:
// gdgoc-web convex/schema.ts as of 10 December 2026. The comments there explain each field.

export const appreciationStatuses = ["draft", "submitted", "reviewing", "revision", "published"] as const;
export const assignmentStatuses = ["draft", "published", "closed"] as const;
export const cohortStatuses = ["setup", "active", "ended"] as const;
export const gatheringStatuses = ["draft", "open", "closed"] as const;
export const techSupportStatuses = ["new", "matched", "inProgress", "closed"] as const;

export type AppreciationValues = {
  fullName: string; memberType: string; campus: string; studyProgram: string; instagram: string; achievement: string;
  eventName: string; organizer: string; level: string; participation: string; teamName: string; teamMembers: string;
  eventDate: string; story: string; documentationLinks: string; publicationConsent: boolean; storyDoc?: string;
};
export type RubricBreakdown = { name: string; max: number; points: number }[];

export const appreciations = pgTable("appreciations", {
  ...system,
  ownerId: text().notNull(),
  ownerName: text().notNull(),
  ownerEmail: text().notNull(),
  clientId: text().notNull(),
  values: jsonb().notNull().$type<AppreciationValues>(),
  status: text({ enum: appreciationStatuses }).notNull(),
  revision: doublePrecision().notNull(),
  updatedAt: doublePrecision().notNull(),
  submittedAt: doublePrecision(),
  reviewNote: text(),
  reviewNoteDoc: text(),
  postUrl: text(),
  reviewedAt: doublePrecision(),
  reviewedBy: text(),
}, (t) => [
  convexIndex("appreciations", "by_owner_updated", t, t.ownerId, t.updatedAt),
  convexIndex("appreciations", "by_owner_client", t, t.ownerId, t.clientId),
  convexIndex("appreciations", "by_status_updated", t, t.status, t.updatedAt),
  oneOf("appreciations", t.status, appreciationStatuses),
]);

export const appreciationReviews = pgTable("appreciation_reviews", {
  ...system,
  appreciationId: text().notNull(),
  reviewerId: text().notNull(),
  status: text({ enum: appreciationStatuses }).notNull(),
  note: text().notNull(),
  noteDoc: text(),
  postUrl: text().notNull(),
  createdAt: doublePrecision().notNull(),
}, (t) => [
  convexIndex("appreciation_reviews", "by_appreciation", t, t.appreciationId),
  oneOf("appreciation_reviews", t.status, appreciationStatuses),
]);

