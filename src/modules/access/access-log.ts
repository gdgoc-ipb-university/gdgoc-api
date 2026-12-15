import { accessLog } from "../../db/schema/members";
import type { MutationCtx } from "../../functions";

type AccessEntry = Omit<typeof accessLog.$inferInsert, "id" | "creationTime" | "at">;
export type AccessChange = AccessEntry["change"];

/** Record a successful change in the same transaction and return its log ID. */
export async function logAccess({ db }: MutationCtx, entry: AccessEntry) {
  const [{ id }] = await db.insert(accessLog).values({ ...entry, at: Date.now() }).returning({ id: accessLog.id });
  return id;
}

/** A community tag as the log stores it: "member", "core:Technical", "bod". */
export function tagValue(memberType: string | null, division: string | null) {
  return memberType && memberType !== "member" && division ? `${memberType}:${division}` : memberType ?? "member";
}
