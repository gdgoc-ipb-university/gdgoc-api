import { sql } from "drizzle-orm";
import { bigint, boolean, index, integer, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

// Better Auth's own tables (#3), in the shape its Drizzle adapter expects, with the fields and indexes of the Convex
// component's tables (@convex-dev/better-auth) so #16 converts them one to one. Not ported: the component's `jwks`
// (Convex tokens go away with Convex) and the two-factor and OAuth-provider tables, which the site never used. The
// app's tables point at `auth_user.id` as `ownerId`; a converted user keeps the component's `_id`.

const at = () => timestamp({ withTimezone: true });

export const authUser = pgTable("auth_user", {
  id: text().primaryKey(),
  name: text().notNull(),
  email: text().notNull(),
  emailVerified: boolean().notNull().default(false),
  image: text(),
  createdAt: at().notNull(),
  updatedAt: at().notNull(),
}, (t) => [
  uniqueIndex("auth_user_email").on(t.email),
  index("auth_user_name").on(t.name),
]);

export const authSession = pgTable("auth_session", {
  id: text().primaryKey(),
  token: text().notNull(),
  userId: text().notNull(),
  expiresAt: at().notNull(),
  ipAddress: text(),
  userAgent: text(),
  createdAt: at().notNull(),
  updatedAt: at().notNull(),
}, (t) => [
  uniqueIndex("auth_session_token").on(t.token),
  index("auth_session_user_id").on(t.userId),
  index("auth_session_expires_at_user_id").on(t.expiresAt, t.userId),
]);

export const authAccount = pgTable("auth_account", {
  id: text().primaryKey(),
  accountId: text().notNull(),
  providerId: text().notNull(),
  userId: text().notNull(),
  accessToken: text(),
  refreshToken: text(),
  idToken: text(),
  accessTokenExpiresAt: at(),
  refreshTokenExpiresAt: at(),
  scope: text(),
  password: text(),
  createdAt: at().notNull(),
  updatedAt: at().notNull(),
}, (t) => [
  // One account per provider identity. Better Auth checks it before linking, but two members linking the same Discord
  // account at once both pass that check; this settles the race in Postgres (#3). The component held no duplicates.
  uniqueIndex("auth_account_provider_id_account_id").on(t.providerId, t.accountId),
  // Two concurrent Discord callbacks for different identities must not leave one owner with two linked accounts.
  uniqueIndex("auth_account_discord_owner").on(t.userId).where(sql`${t.providerId} = 'discord'`),
  index("auth_account_provider_id_user_id").on(t.providerId, t.userId),
  index("auth_account_user_id").on(t.userId),
]);

export const authVerification = pgTable("auth_verification", {
  id: text().primaryKey(),
  identifier: text().notNull(),
  value: text().notNull(),
  expiresAt: at().notNull(),
  createdAt: at().notNull(),
  updatedAt: at().notNull(),
}, (t) => [
  index("auth_verification_identifier").on(t.identifier),
  index("auth_verification_expires_at").on(t.expiresAt),
]);

export const authRateLimit = pgTable("auth_rate_limit", {
  id: text().primaryKey(),
  key: text().notNull(),
  count: integer().notNull(),
  // Milliseconds, as Better Auth keeps it.
  lastRequest: bigint({ mode: "number" }).notNull(),
}, (t) => [uniqueIndex("auth_rate_limit_key").on(t.key)]);

/** The tables by the model names Better Auth asks its adapter for. */
export const authSchema = {
  user: authUser, session: authSession, account: authAccount, verification: authVerification, rateLimit: authRateLimit,
};
