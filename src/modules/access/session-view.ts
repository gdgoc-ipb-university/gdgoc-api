import { eq } from "drizzle-orm";
import type { Tx } from "../../db/client";
import { viewAs } from "../../db/schema/members";
import { unique } from "../../db/unique";

/** The session remains read-only until its view ends, even if it can no longer see the target. */
export async function activeSessionView(db: Tx, sessionId: string) {
  const view = unique(await db.select().from(viewAs).where(eq(viewAs.sessionId, sessionId)).limit(2), "view for session");
  return view && view.expiresAt > Date.now() ? view : null;
}
