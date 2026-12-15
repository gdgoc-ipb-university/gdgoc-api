import { boolean, doublePrecision, pgTable, text } from "drizzle-orm/pg-core";
import { convexIndex, oneOf, searchIndex, system } from "./convex";

// Discord linking and role sync, and the bot's read API. gdgoc-web convex/schema.ts as of 10 December 2026; the
// comments there explain each field.

export const discordJoinStatuses = ["pending", "joined", "failed"] as const;

export const discordLinkTries = pgTable("discord_link_tries", {
  ...system("discordLinkTries"),
  ownerId: text().notNull(),
  tokens: doublePrecision().notNull(),
  tokensAt: doublePrecision().notNull(),
}, (t) => [convexIndex("discord_link_tries", "by_owner", t, t.ownerId)]);

export const discordLinks = pgTable("discord_links", {
  ...system("discordLinks"),
  ownerId: text().notNull(),
  discordId: text().notNull(),
  username: text(),
  linkedAt: doublePrecision().notNull(),
  joinStatus: text({ enum: discordJoinStatuses }).notNull(),
  attempts: doublePrecision().notNull(),
  lastSyncedAt: doublePrecision(),
  lastError: text(),
  roles: text().array(),
  rolesSyncedAt: doublePrecision(),
  roleError: text(),
  // A Convex scheduled function's id; the role sync's pg-boss job id once #13 ports it.
  roleJobId: text(),
  roleRerun: boolean(),
}, (t) => [
  convexIndex("discord_links", "by_owner", t, t.ownerId),
  convexIndex("discord_links", "by_discord", t, t.discordId),
  searchIndex("discord_links", "search_username", t.username),
  oneOf("discord_links", t.joinStatus, discordJoinStatuses),
]);

export const discordRoleRemovals = pgTable("discord_role_removals", {
  ...system("discordRoleRemovals"),
  discordId: text().notNull(),
  requestedAt: doublePrecision().notNull(),
  attempts: doublePrecision().notNull(),
  lastError: text(),
  jobId: text(),
}, (t) => [convexIndex("discord_role_removals", "by_discord", t, t.discordId)]);

export const botRequests = pgTable("bot_requests", {
  ...system("botRequests"),
  tokens: doublePrecision().notNull(),
  tokensAt: doublePrecision().notNull(),
});

export const botEventVersions = pgTable("bot_event_versions", {
  ...system("botEventVersions"),
  eventId: text().notNull(),
  content: text().notNull(),
  updatedAt: doublePrecision().notNull(),
}, (t) => [convexIndex("bot_event_versions", "by_event", t, t.eventId)]);
