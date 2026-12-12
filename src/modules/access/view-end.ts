import { eq, inArray, lte, type SQL } from "drizzle-orm";
import { t } from "elysia";
import { accessLog, viewAs } from "../../db/schema/members";
import { type FunctionDeps, mutation, type MutationCtx, runMutation } from "../../functions";
import { notify } from "../../live/notices";
import { sessionView } from "./session-view";
import { permittedView, viewSubject } from "./view-subject";

type View = typeof viewAs.$inferSelect;
type Ending = "expired" | "stopped" | "revoked";
export const viewExpiryBatchSize = 100;

/** Only rows actually deleted get an audit entry, attributed to their original actor even for a worker's batch. */
async function endMatching({ db }: MutationCtx, filter: SQL, how: Ending) {
  const ended = await db.delete(viewAs).where(filter).returning({
    id: viewAs.id, actorId: viewAs.actorId, targetId: viewAs.targetId, roleId: viewAs.roleId, detail: viewAs.detail,
  });
  if (ended.length) {
    for (const actorId of new Set(ended.map((row) => row.actorId))) await notify(db, `member:${actorId}`, ["viewAs.current"]);
    const at = Date.now();
    await db.insert(accessLog).values(ended.map(({ id, actorId, targetId, roleId, detail }) => ({
      at, actorId, targetId: targetId ?? "", roleId, detail, change: "viewAsEnded" as const, from: "", to: how,
      viewAs: { id, targetId: targetId ?? "", detail },
    })));
  }
  return ended.length;
}

export async function endView(ctx: MutationCtx, view: View, how: Ending) {
  await endMatching(ctx, eq(viewAs.id, view.id), how);
}

/** The sole write allowed while viewing: no request-provided session, actor or view ID. */
export async function stopSessionView(ctx: MutationCtx): Promise<null> {
  if (!ctx.identity?.sessionId) return null;
  const view = await sessionView(ctx.db, ctx.identity.sessionId);
  if (!view || view.actorId !== ctx.identity.subject) return null;
  let how: Ending = "expired";
  if (view.expiresAt > Date.now()) {
    const subject = await viewSubject(ctx, view.mode === "user"
      ? { kind: "user", ownerId: view.targetId ?? "" } : { kind: "role", roleId: view.roleId });
    how = await permittedView(ctx, view, subject) ? "stopped" : "revoked";
  }
  await endView(ctx, view, how);
  return null;
}

export const expireDueViews = mutation({
  internal: true,
  args: t.Object({}),
  handler: async (ctx) => {
    const due = await ctx.db.select({ id: viewAs.id }).from(viewAs).where(lte(viewAs.expiresAt, Date.now()))
      .orderBy(viewAs.expiresAt, viewAs.id).limit(viewExpiryBatchSize).for("update", { skipLocked: true });
    if (!due.length) return 0;
    return endMatching(ctx, inArray(viewAs.id, due.map(({ id }) => id)), "expired");
  },
});

/** Every due view, one batch per transaction, until none is left: the worker's `viewAs.expireDue` and its manual run. */
export async function expireAllDueViews(deps: FunctionDeps) {
  let total = 0, count: number;
  do {
    count = await runMutation(deps, null, expireDueViews, {});
    total += count;
  } while (count > 0);
  return total;
}
