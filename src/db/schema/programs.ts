import { boolean, doublePrecision, index, jsonb, pgTable, primaryKey, text } from "drizzle-orm/pg-core";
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
  ...system("appreciations"),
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
  ...system("appreciationReviews"),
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

export const assignments = pgTable("assignments", {
  ...system("assignments"),
  title: text().notNull(),
  slug: text(),
  description: text().notNull(),
  descriptionDoc: text(),
  dueAt: doublePrecision(),
  status: text({ enum: assignmentStatuses }).notNull(),
  revision: doublePrecision().notNull(),
  createdBy: text().notNull(),
  createdAt: doublePrecision().notNull(),
  updatedAt: doublePrecision().notNull(),
  publishedAt: doublePrecision(),
  maxScore: doublePrecision(),
  rubric: jsonb().$type<{ name: string; max: number }[]>(),
  reviewers: text().array(),
  audience: text().array().$type<(typeof memberTypes)[number][]>(),
  cohortId: text(),
  cohortRoles: text().array(),
  kind: text({ enum: ["flag"] }),
  maxPoints: doublePrecision(),
  minPoints: doublePrecision(),
  decrement: doublePrecision(),
}, (t) => [
  convexIndex("assignments", "by_status_due", t, t.status, t.dueAt),
  convexIndex("assignments", "by_updated", t, t.updatedAt),
  convexIndex("assignments", "by_cohort", t, t.cohortId),
  oneOf("assignments", t.status, assignmentStatuses),
  oneOf("assignments", t.kind, ["flag"]),
  everyOf("assignments", t.audience, memberTypes),
]);

export const assignmentSlugs = pgTable("assignment_slugs", {
  ...system("assignmentSlugs"),
  slug: text().notNull(),
  assignmentId: text().notNull(),
}, (t) => [
  convexIndex("assignment_slugs", "by_slug", t, t.slug),
  convexIndex("assignment_slugs", "by_assignment", t, t.assignmentId),
]);

export const assignmentSubmissions = pgTable("assignment_submissions", {
  ...system("assignmentSubmissions"),
  assignmentId: text().notNull(),
  ownerId: text().notNull(),
  answer: text().notNull(),
  answerDoc: text(),
  revision: doublePrecision().notNull(),
  submittedAt: doublePrecision().notNull(),
  score: doublePrecision(),
  feedback: text(),
  feedbackDoc: text(),
  reviewedAt: doublePrecision(),
  reviewedBy: text(),
  breakdown: jsonb().$type<RubricBreakdown>(),
  revisionRequestedAt: doublePrecision(),
}, (t) => [
  convexIndex("assignment_submissions", "by_assignment_owner", t, t.assignmentId, t.ownerId),
  convexIndex("assignment_submissions", "by_assignment_submitted", t, t.assignmentId, t.submittedAt),
  convexIndex("assignment_submissions", "by_owner", t, t.ownerId),
]);

export const submissionReviews = pgTable("submission_reviews", {
  ...system("submissionReviews"),
  submissionId: text().notNull(),
  assignmentId: text().notNull(),
  reviewerId: text().notNull(),
  score: doublePrecision(),
  breakdown: jsonb().$type<RubricBreakdown>(),
  feedback: text().notNull(),
  feedbackDoc: text(),
  createdAt: doublePrecision().notNull(),
  revisionRequested: boolean(),
}, (t) => [convexIndex("submission_reviews", "by_submission", t, t.submissionId, t.createdAt)]);

export const submissionFiles = pgTable("submission_files", {
  ...system("submissionFiles"),
  assignmentId: text().notNull(),
  ownerId: text().notNull(),
  storageId: text().notNull(),
  name: text().notNull(),
  contentType: text().notNull(),
  size: doublePrecision().notNull(),
  createdAt: doublePrecision().notNull(),
  submissionId: text(),
}, (t) => [
  convexIndex("submission_files", "by_storage", t, t.storageId),
  convexIndex("submission_files", "by_submission", t, t.submissionId, t.createdAt),
  convexIndex("submission_files", "by_owner_assignment", t, t.ownerId, t.assignmentId),
  convexIndex("submission_files", "by_assignment", t, t.assignmentId),
]);

export const assignmentFlags = pgTable("assignment_flags", {
  ...system("assignmentFlags"),
  assignmentId: text().notNull(),
  flag: text().notNull(),
  updatedAt: doublePrecision().notNull(),
  updatedBy: text().notNull(),
}, (t) => [convexIndex("assignment_flags", "by_assignment", t, t.assignmentId)]);

/** A flag task's optional tutorial (gdgoc-web#970), apart from the assignment so a read of the task never carries it. */
export const assignmentTutorials = pgTable("assignment_tutorials", {
  assignmentId: text().primaryKey(),
  text: text().notNull(),
  doc: text(),
  updatedAt: doublePrecision().notNull(),
  updatedBy: text().notNull(),
});

/** Who opened a task's tutorial: kept for good, even if the tutorial is edited or removed, so its cost stays. */
export const flagTutorialOpens = pgTable("flag_tutorial_opens", {
  assignmentId: text().notNull(),
  ownerId: text().notNull(),
  openedAt: doublePrecision().notNull(),
}, (t) => [
  primaryKey({ columns: [t.assignmentId, t.ownerId] }),
  index("flag_tutorial_opens_by_owner").on(t.ownerId),
]);

export const flagSolves = pgTable("flag_solves", {
  ...system("flagSolves"),
  assignmentId: text().notNull(),
  ownerId: text().notNull(),
  points: doublePrecision().notNull(),
  place: doublePrecision().notNull(),
  solvedAt: doublePrecision().notNull(),
  /** Solved after opening the tutorial. Null for every other solve, including those from before tutorials. */
  withTutorial: boolean(),
}, (t) => [
  convexIndex("flag_solves", "by_assignment", t, t.assignmentId, t.solvedAt),
  convexIndex("flag_solves", "by_assignment_owner", t, t.assignmentId, t.ownerId),
  convexIndex("flag_solves", "by_owner", t, t.ownerId),
]);

export const flagBoard = pgTable("flag_board", {
  ...system("flagBoard"),
  players: doublePrecision().notNull(),
  solves: doublePrecision().notNull(),
  builtAt: doublePrecision().notNull(),
});

export const flagBoardRanks = pgTable("flag_board_ranks", {
  ...system("flagBoardRanks"),
  ownerId: text().notNull(),
  rank: doublePrecision().notNull(),
  name: text().notNull(),
  points: doublePrecision().notNull(),
  tasks: doublePrecision().notNull(),
  firstBloods: doublePrecision().notNull(),
  reachedAt: doublePrecision().notNull(),
}, (t) => [
  convexIndex("flag_board_ranks", "by_owner", t, t.ownerId),
  convexIndex("flag_board_ranks", "by_rank", t, t.rank),
]);

export const flagTaskStats = pgTable("flag_task_stats", {
  ...system("flagTaskStats"),
  assignmentId: text().notNull(),
  solves: doublePrecision().notNull(),
  firstBlood: jsonb().$type<{ ownerId: string; name: string }>(),
}, (t) => [convexIndex("flag_task_stats", "by_assignment", t, t.assignmentId)]);

export const flagBoardState = pgTable("flag_board_state", {
  ...system("flagBoardState"),
  pendingAt: doublePrecision(),
});

export const flagAttempts = pgTable("flag_attempts", {
  ...system("flagAttempts"),
  assignmentId: text().notNull(),
  ownerId: text().notNull(),
  wrong: doublePrecision().notNull(),
  lastWrongAt: doublePrecision().notNull(),
  tokens: doublePrecision().notNull(),
  tokensAt: doublePrecision().notNull(),
}, (t) => [
  convexIndex("flag_attempts", "by_assignment_owner", t, t.assignmentId, t.ownerId),
  convexIndex("flag_attempts", "by_owner", t, t.ownerId),
]);

export const cohorts = pgTable("cohorts", {
  ...system("cohorts"),
  slug: text().notNull(),
  name: text().notNull(),
  roles: jsonb().notNull().$type<{ key: string; name: string }[]>(),
  status: text({ enum: cohortStatuses }).notNull(),
  attendanceTarget: doublePrecision(),
  createdBy: text().notNull(),
  createdAt: doublePrecision().notNull(),
  updatedAt: doublePrecision().notNull(),
}, (t) => [
  convexIndex("cohorts", "by_slug", t, t.slug),
  oneOf("cohorts", t.status, cohortStatuses),
]);

export const enrolments = pgTable("enrolments", {
  ...system("enrolments"),
  cohortId: text().notNull(),
  email: text().notNull(),
  name: text().notNull(),
  role: text().notNull(),
  ownerId: text(),
  claimedAt: doublePrecision(),
  status: text({ enum: ["active", "withdrawn"] }).notNull(),
  teamId: text(),
  importedAt: doublePrecision().notNull(),
  importedBy: text().notNull(),
  withdrawnAt: doublePrecision(),
  withdrawnBy: text(),
}, (t) => [
  convexIndex("enrolments", "by_cohort_email", t, t.cohortId, t.email),
  convexIndex("enrolments", "by_email", t, t.email),
  convexIndex("enrolments", "by_owner", t, t.ownerId),
  convexIndex("enrolments", "by_cohort_role", t, t.cohortId, t.role),
  convexIndex("enrolments", "by_team", t, t.teamId),
  oneOf("enrolments", t.status, ["active", "withdrawn"]),
]);

export const teams = pgTable("teams", {
  ...system("teams"),
  cohortId: text().notNull(),
  name: text().notNull(),
  createdBy: text().notNull(),
  createdAt: doublePrecision().notNull(),
  updatedAt: doublePrecision().notNull(),
}, (t) => [convexIndex("teams", "by_cohort", t, t.cohortId)]);

export const cohortMentors = pgTable("cohort_mentors", {
  ...system("cohortMentors"),
  cohortId: text().notNull(),
  ownerId: text().notNull(),
  role: text().notNull(),
  addedBy: text().notNull(),
  addedAt: doublePrecision().notNull(),
}, (t) => [
  convexIndex("cohort_mentors", "by_owner_cohort", t, t.ownerId, t.cohortId),
  convexIndex("cohort_mentors", "by_cohort_role", t, t.cohortId, t.role),
]);

export const gatherings = pgTable("gatherings", {
  ...system("gatherings"),
  title: text().notNull(),
  startsAt: doublePrecision().notNull(),
  endsAt: doublePrecision().notNull(),
  venue: text().notNull(),
  audience: text().array().notNull().$type<(typeof memberTypes)[number][]>(),
  status: text({ enum: gatheringStatuses }).notNull(),
  helpers: text().array().notNull(),
  createdBy: text().notNull(),
  createdAt: doublePrecision().notNull(),
  updatedAt: doublePrecision().notNull(),
}, (t) => [
  convexIndex("gatherings", "by_starts", t, t.startsAt),
  convexIndex("gatherings", "by_status", t, t.status, t.startsAt),
  oneOf("gatherings", t.status, gatheringStatuses),
  everyOf("gatherings", t.audience, memberTypes),
]);

export const checkIns = pgTable("check_ins", {
  ...system("checkIns"),
  gatheringId: text().notNull(),
  ownerId: text().notNull(),
  checkedInAt: doublePrecision().notNull(),
  checkedInBy: text().notNull(),
  method: text({ enum: ["scan", "manual"] }).notNull(),
  outsideAudience: boolean().notNull(),
}, (t) => [
  convexIndex("check_ins", "by_gathering_owner", t, t.gatheringId, t.ownerId),
  convexIndex("check_ins", "by_owner", t, t.ownerId, t.checkedInAt),
  oneOf("check_ins", t.method, ["scan", "manual"]),
]);

export const techSupportRequests = pgTable("tech_support_requests", {
  ...system("techSupportRequests"),
  ownerId: text().notNull(),
  competition: text().notNull(),
  competitionUrl: text().notNull(),
  deadline: text().notNull(),
  participation: text({ enum: ["team", "solo"] }).notNull(),
  teamName: text(),
  helpKinds: text().array().notNull(),
  progress: text().notNull(),
  progressDoc: text(),
  status: text({ enum: techSupportStatuses }).notNull(),
  whatsapp: text(),
  discord: text(),
  mentorName: text(),
  note: text(),
  submittedAt: doublePrecision().notNull(),
  updatedAt: doublePrecision().notNull(),
  matchedAt: doublePrecision(),
  closedAt: doublePrecision(),
  handledBy: text(),
}, (t) => [
  convexIndex("tech_support_requests", "by_owner", t, t.ownerId, t.submittedAt),
  convexIndex("tech_support_requests", "by_submitted", t, t.submittedAt),
  oneOf("tech_support_requests", t.participation, ["team", "solo"]),
  oneOf("tech_support_requests", t.status, techSupportStatuses),
]);
