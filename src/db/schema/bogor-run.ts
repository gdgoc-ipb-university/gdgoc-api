import { boolean, doublePrecision, pgTable, text } from "drizzle-orm/pg-core";
import { convexIndex, oneOf, system } from "./convex";

// Bogor Run: accepted runs, bests per period, staff moderation and counters. gdgoc-web convex/schema.ts as of
// 10 December 2026; the comments there explain each field.

export const gameRuns = pgTable("game_runs", {
  ...system("gameRuns"),
  ownerId: text().notNull(),
  nonce: text().notNull(),
  seed: doublePrecision().notNull(),
  issuedAt: doublePrecision().notNull(),
  endTick: doublePrecision().notNull(),
  score: doublePrecision().notNull(),
  week: text().notNull(),
  submittedAt: doublePrecision().notNull(),
}, (t) => [
  convexIndex("game_runs", "by_nonce", t, t.nonce),
  convexIndex("game_runs", "by_owner", t, t.ownerId, t.submittedAt),
  convexIndex("game_runs", "by_submitted", t, t.submittedAt),
]);

export const gameBests = pgTable("game_bests", {
  ...system("gameBests"),
  ownerId: text().notNull(),
  period: text().notNull(),
  score: doublePrecision().notNull(),
  name: text().notNull(),
  achievedAt: doublePrecision().notNull(),
  hidden: boolean().notNull(),
  endTick: doublePrecision(),
}, (t) => [
  convexIndex("game_bests", "by_owner_period", t, t.ownerId, t.period),
  convexIndex("game_bests", "by_period_hidden_score", t, t.period, t.hidden, t.score),
]);

export const gamePlayers = pgTable("game_players", {
  ...system("gamePlayers"),
  ownerId: text().notNull(),
  hiddenAt: doublePrecision(),
  hiddenBy: text(),
  hiddenByRole: text({ enum: ["owner", "admin"] }),
  restoredAt: doublePrecision(),
  restoredBy: text(),
}, (t) => [
  convexIndex("game_players", "by_owner", t, t.ownerId),
  oneOf("game_players", t.hiddenByRole, ["owner", "admin"]),
]);

export const gameStats = pgTable("game_stats", {
  ...system("gameStats"),
  period: text().notNull(),
  players: doublePrecision().notNull(),
  runs: doublePrecision().notNull(),
}, (t) => [convexIndex("game_stats", "by_period", t, t.period)]);
