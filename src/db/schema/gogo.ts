import { sql } from "drizzle-orm";
import { boolean, doublePrecision, index, pgTable, primaryKey, text, uniqueIndex, vector } from "drizzle-orm/pg-core";
import { dmActions, type DmAttachment, dmAuthors, dmFailures, type DmReaction, dmStates } from "../../../packages/shared/gogo-dm";
import { newId } from "../id";
import { convexIndex, jsonObject, oneOf, searchIndex, system } from "./convex";
import type { DmReactionEvent } from "../../modules/gogo/dms";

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
  /** Whether the bot, on its last DM call, said it sends the notice before a chat staff start (gdgoc-web#947). */
  startsDms: boolean(),
});

// The DM inbox (gdgoc-web#929, ADR 0028). These tables never existed in Convex, so their ids carry no table number
// (`system()` would refuse them while CONVEX_TABLE_NUMBERS is set), and without a `creationTime` the switch's tools leave
// them out.
const row = {
  id: text().primaryKey().$defaultFn(newId),
  createdAt: doublePrecision().notNull().$defaultFn(() => Date.now()),
};

/** One person's DM with Gogo. `version` is Gogo's counter at the last change to it or its messages, which the page polls by. */
export const gogoDmConversations = pgTable("gogo_dm_conversations", {
  ...row,
  discordId: text().notNull(),
  name: text().notNull(),
  username: text().notNull(),
  lastMessageAt: doublePrecision().notNull(),
  /** Gogo's own answers are off until then: 12 hours after the last staff reply. */
  takenOverUntil: doublePrecision(),
  takenOverBy: text(),
  /** Staff started it, and nothing says yet that the person had the notice: only a bot that sends it first gets its replies. */
  needsNotice: boolean().notNull().default(false),
  version: doublePrecision().notNull(),
}, (t) => [
  uniqueIndex("gogo_dm_conversations_by_discord").on(t.discordId),
  index("gogo_dm_conversations_by_last").on(t.lastMessageAt, t.id),
  index("gogo_dm_conversations_by_taken_over").on(t.takenOverUntil),
]);

/** A message of either side. A staff reply is one from the moment it's queued: `state` says where it is. */
export const gogoDmMessages = pgTable("gogo_dm_messages", {
  ...row,
  conversationId: text().notNull().references(() => gogoDmConversations.id, { onDelete: "cascade" }),
  /** Unset while a staff reply waits. */
  discordMessageId: text(),
  author: text({ enum: dmAuthors }).notNull(),
  text: text().notNull(),
  attachments: jsonObject().notNull().$type<DmAttachment[]>(),
  /** The Discord id of the message this one replies to, which may not be here (gdgoc-web#939). */
  replyToDiscordId: text(),
  /** The reactions on it now (gdgoc-web#945). */
  reactions: jsonObject().notNull().default(sql`'[]'::jsonb`).$type<DmReaction[]>(),
  /** When the bot saw the last reaction event applied here, so one that comes again changes nothing. */
  reactionsAt: doublePrecision(),
  sentAt: doublePrecision().notNull(),
  editedAt: doublePrecision(),
  /** Deleted in Discord: the row stays, without text, until the purge, so a retried push can't bring it back. */
  deletedAt: doublePrecision(),
  staffId: text(),
  /** The id the staff member's browser made, so a retried request queues one reply. */
  clientId: text(),
  state: text({ enum: dmStates }),
  failure: text({ enum: dmFailures }),
  version: doublePrecision().notNull(),
}, (t) => [
  uniqueIndex("gogo_dm_messages_by_discord").on(t.discordMessageId),
  uniqueIndex("gogo_dm_messages_by_client").on(t.clientId),
  index("gogo_dm_messages_by_conversation").on(t.conversationId, t.sentAt, t.id),
  index("gogo_dm_messages_by_version").on(t.conversationId, t.version),
  index("gogo_dm_messages_by_sent").on(t.sentAt),
  index("gogo_dm_messages_by_reply").on(t.conversationId, t.replyToDiscordId).where(sql`${t.replyToDiscordId} is not null`),
  index("gogo_dm_messages_waiting").on(t.createdAt).where(sql`${t.state} = 'waiting'`),
  oneOf("gogo_dm_messages", t.author, dmAuthors),
  oneOf("gogo_dm_messages", t.state, dmStates),
  oneOf("gogo_dm_messages", t.failure, dmFailures),
]);

/**
 * Reaction events on a message that isn't here yet, applied when it comes: the message itself, or the Discord id of a
 * staff reply. One the inbox never gets is dropped by the daily purge, or with the person's conversation.
 */
export const gogoDmEarlyReactions = pgTable("gogo_dm_early_reactions", {
  discordMessageId: text().notNull(),
  at: doublePrecision().notNull(),
  /** The person whose DM it is. */
  userId: text().notNull(),
  event: jsonObject().notNull().$type<DmReactionEvent>(),
  heldAt: doublePrecision().notNull(),
}, (t) => [
  primaryKey({ columns: [t.discordMessageId, t.at] }),
  index("gogo_dm_early_reactions_by_user").on(t.userId),
]);

/** Up to which message each staff member has read a conversation, for the list's unread mark. */
export const gogoDmReads = pgTable("gogo_dm_reads", {
  conversationId: text().notNull().references(() => gogoDmConversations.id, { onDelete: "cascade" }),
  ownerId: text().notNull(),
  readAt: doublePrecision().notNull(),
}, (t) => [primaryKey({ columns: [t.ownerId, t.conversationId] })]);

/** Who opened, started, answered, held, handed back or deleted a conversation: kept a year, by Discord id, never with text. */
export const gogoDmAudit = pgTable("gogo_dm_audit", {
  id: row.id,
  at: doublePrecision().notNull(),
  actorId: text().notNull(),
  action: text({ enum: dmActions }).notNull(),
  discordId: text().notNull(),
}, (t) => [
  index("gogo_dm_audit_by_at").on(t.at, t.id),
  index("gogo_dm_audit_opened").on(t.actorId, t.discordId, t.at).where(sql`${t.action} = 'opened'`),
  oneOf("gogo_dm_audit", t.action, dmActions),
]);
