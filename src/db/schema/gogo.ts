import { boolean, doublePrecision, index, pgTable, text, vector } from "drizzle-orm/pg-core";
import { convexIndex, jsonObject, oneOf, searchIndex, system } from "./convex";

// Gogo's community memory, its vectors for search by meaning, teachers, channels, activity and audit. gdgoc-web
// convex/schema.ts as of 10 December 2026; the comments there explain each field.

export const gogoKinds = ["fact", "rule"] as const;
export const gogoSources = ["staff", "trusted", "member"] as const;
export const gogoLivelinesses = ["quiet", "normal", "lively"] as const;
export const gogoVias = ["dashboard", "discord", "chat", "gogo"] as const;
export const gogoActions = [
  "factAdded", "factEdited", "factPinned", "factUnpinned", "factDeleted",
  "teacherAllowed", "teacherRemoved", "channelChanged", "channelsReset", "imported",
] as const;

/** voyage-4's vector length (gdgoc-web ADR 0019). */
export const GOGO_EMBEDDING_DIMENSIONS = 1024;

type GogoLimit = { used: number; cap: number };

export const gogoFacts = pgTable("gogo_facts", {
  ...system("gogoFacts"),
  kind: text({ enum: gogoKinds }).notNull(),
  text: text().notNull(),
  topic: text().notNull(),
  source: text({ enum: gogoSources }).notNull(),
  teacherId: text(),
  triggers: text().array().notNull(),
  pinned: boolean().notNull(),
  createdAt: doublePrecision().notNull(),
  lastUsedAt: doublePrecision().notNull(),
  version: doublePrecision().notNull(),
  ref: text(),
  addedBy: text(),
  deletedAt: doublePrecision(),
}, (t) => [
  convexIndex("gogo_facts", "by_version", t, t.version),
  convexIndex("gogo_facts", "by_ref", t, t.ref),
  convexIndex("gogo_facts", "by_deleted", t, t.deletedAt),
  searchIndex("gogo_facts", "search_text", t.text),
  oneOf("gogo_facts", t.kind, gogoKinds),
  oneOf("gogo_facts", t.source, gogoSources),
]);

export const gogoFactVectors = pgTable("gogo_fact_vectors", {
  ...system("gogoFactVectors"),
  factId: text().notNull(),
  text: text().notNull(),
  embedding: vector({ dimensions: GOGO_EMBEDDING_DIMENSIONS }).notNull(),
}, (t) => [
  convexIndex("gogo_fact_vectors", "by_fact", t, t.factId),
  // Convex's vector index compared by cosine similarity; HNSW on cosine distance answers the same nearest facts.
  index("gogo_fact_vectors_by_embedding").using("hnsw", t.embedding.op("vector_cosine_ops")),
]);

export const gogoTeachers = pgTable("gogo_teachers", {
  ...system("gogoTeachers"),
  discordId: text().notNull(),
  name: text(),
  allowedAt: doublePrecision().notNull(),
  allowedBy: text().notNull(),
  version: doublePrecision().notNull(),
  removedAt: doublePrecision(),
}, (t) => [
  convexIndex("gogo_teachers", "by_discord", t, t.discordId),
  convexIndex("gogo_teachers", "by_version", t, t.version),
  convexIndex("gogo_teachers", "by_removed", t, t.removedAt),
]);

export const gogoChannels = pgTable("gogo_channels", {
  ...system("gogoChannels"),
  channelId: text().notNull(),
  name: text().notNull(),
  category: text(),
  position: doublePrecision().notNull(),
  envChat: boolean().notNull(),
  gone: boolean().notNull(),
  goneAt: doublePrecision(),
  reads: boolean().notNull(),
  chimes: boolean().notNull(),
  liveliness: text({ enum: gogoLivelinesses }).notNull(),
  paused: boolean().notNull(),
  pausedUntil: doublePrecision(),
  version: doublePrecision().notNull(),
  updatedAt: doublePrecision().notNull(),
}, (t) => [
  convexIndex("gogo_channels", "by_channel", t, t.channelId),
  convexIndex("gogo_channels", "by_version", t, t.version),
  oneOf("gogo_channels", t.liveliness, gogoLivelinesses),
]);

export const gogoActivity = pgTable("gogo_activity", {
  ...system("gogoActivity"),
  day: text().notNull(),
  channelId: text().notNull(),
  answers: doublePrecision().notNull(),
  chimeIns: doublePrecision().notNull(),
  reactions: doublePrecision().notNull(),
  requests: doublePrecision().notNull(),
  limited: doublePrecision().notNull(),
  learned: doublePrecision().notNull(),
  costMicroUsd: doublePrecision().notNull(),
  updatedAt: doublePrecision().notNull(),
}, (t) => [convexIndex("gogo_activity", "by_day", t, t.day, t.channelId)]);

export const gogoDays = pgTable("gogo_days", {
  ...system("gogoDays"),
  day: text().notNull(),
  limits: jsonObject().notNull().$type<{ answers: GogoLimit; chimeIns: GogoLimit; digests: GogoLimit; triage: GogoLimit }>(),
  updatedAt: doublePrecision().notNull(),
}, (t) => [convexIndex("gogo_days", "by_day", t, t.day)]);

export const gogoAudit = pgTable("gogo_audit", {
  ...system("gogoAudit"),
  at: doublePrecision().notNull(),
  via: text({ enum: gogoVias }).notNull(),
  actorId: text(),
  discordId: text(),
  action: text({ enum: gogoActions }).notNull(),
  target: text().notNull(),
  detail: text(),
}, (t) => [
  convexIndex("gogo_audit", "by_at", t, t.at),
  oneOf("gogo_audit", t.via, gogoVias),
  oneOf("gogo_audit", t.action, gogoActions),
]);

export const gogoState = pgTable("gogo_state", {
  ...system("gogoState"),
  version: doublePrecision().notNull(),
  floor: doublePrecision().notNull(),
  channelsConfigured: boolean().notNull(),
  importedAt: doublePrecision(),
  storeId: text(),
});

export const gogoRequests = pgTable("gogo_requests", {
  ...system("gogoRequests"),
  tokens: doublePrecision().notNull(),
  tokensAt: doublePrecision().notNull(),
  lastSeenAt: doublePrecision(),
});
