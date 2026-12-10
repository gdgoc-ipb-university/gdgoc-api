import { boolean, doublePrecision, index, jsonb, pgTable, text, vector } from "drizzle-orm/pg-core";
import { convexIndex, oneOf, searchIndex, system } from "./convex";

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
  ...system,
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
  ...system,
  factId: text().notNull(),
  text: text().notNull(),
  embedding: vector({ dimensions: GOGO_EMBEDDING_DIMENSIONS }).notNull(),
}, (t) => [
  convexIndex("gogo_fact_vectors", "by_fact", t, t.factId),
  // Convex's vector index compared by cosine similarity; HNSW on cosine distance answers the same nearest facts.
  index("gogo_fact_vectors_by_embedding").using("hnsw", t.embedding.op("vector_cosine_ops")),
]);

export const gogoTeachers = pgTable("gogo_teachers", {
  ...system,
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

