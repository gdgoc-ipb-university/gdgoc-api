import { inArray } from "drizzle-orm";
import type { Tx } from "../db/client";
import { authUser } from "../db/schema/auth";

// Helpers over Better Auth's users that modules need, ported from gdgoc-web convex/auth.ts.

/** Owners are the verified emails in APPRECIATION_ADMIN_EMAILS; they are never stored in the database. */
export function isOwner(email: string, verified: boolean, ownerEmails: readonly string[]) {
  return verified && ownerEmails.includes(email.toLowerCase());
}

/**
 * The emails of these accounts by id, in one query rather than one per account, which in Convex cost about 20 ms each
 * (gdgoc-web #684, #727).
 */
export async function emailsOf(db: Tx, ids: string[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids)];
  if (!wanted.length) return new Map();
  const rows = await db.select({ id: authUser.id, email: authUser.email }).from(authUser).where(inArray(authUser.id, wanted));
  return new Map(rows.map((row) => [row.id, row.email]));
}
