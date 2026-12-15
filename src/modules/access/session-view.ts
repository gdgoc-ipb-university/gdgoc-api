import { eq } from "drizzle-orm";
import type { Tx } from "../../db/client";
import { viewAs } from "../../db/schema/members";
import { unique } from "../../db/unique";

export async function sessionView(db: Tx, sessionId: string) {
  return unique(await db.select().from(viewAs).where(eq(viewAs.sessionId, sessionId)).limit(2), "view for session");
}

/** The session remains read-only until its view ends, even if it can no longer see the target. */
export async function activeSessionView(db: Tx, sessionId: string) {
  const view = await sessionView(db, sessionId);
  return view && view.expiresAt > Date.now() ? view : null;
}
