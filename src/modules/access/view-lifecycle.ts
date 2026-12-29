import { t } from "elysia";
import { cleanReason, defaultViewAsLength, reasonProblem, viewAsLengths } from "../../../packages/shared/src/lib/view-as";
import { viewAs } from "../../db/schema/members";
import { ApiError, mutation, query } from "../../functions";
import { literals } from "../../literals";
import { logAccess } from "./access-log";
import { requirePermission } from "./permissions";
import { activeSessionView, sessionView } from "./session-view";
import { endView, stopSessionView } from "./view-end";
import { permittedView, viewRefusal, viewSubject } from "./view-subject";

export const start = mutation({
  args: t.Object({ target: t.Union([
    t.Object({ kind: t.Literal("user"), ownerId: t.String() }),
    t.Object({ kind: t.Literal("role"), roleId: t.Union([t.String(), t.Null()]) }),
  ]), reason: t.String(), minutes: t.Optional(literals(viewAsLengths)) }),
  handler: async (ctx, { target, reason, minutes = defaultViewAsLength }) => {
    const actor = await requirePermission(ctx, "impersonate.view");
    const sessionId = ctx.identity?.sessionId;
    if (!sessionId) throw new ApiError("UNAUTHENTICATED", "Masuk kembali dengan akun Google untuk melanjutkan.", 401);
    const problem = reasonProblem(reason);
    if (problem) throw new ApiError("VALIDATION", problem);
    const subject = await viewSubject(ctx, target);
    if (!subject) throw new ApiError("NOT_FOUND", "Akun atau peran ini tidak ditemukan.", 404);
    const refusal = viewRefusal(actor, subject);
    if (refusal) throw new ApiError("FORBIDDEN", refusal, 403);
    // runMutation has already ruled out a live row in this transaction. End any expired predecessor first.
    const previous = await sessionView(ctx.db, sessionId);
    if (previous) await endView(ctx, previous, "expired");
    const startedAt = Date.now(), expiresAt = startedAt + minutes * 60_000;
    const targetId = subject.kind === "user" ? subject.ownerId : null;
    const roleId = subject.kind === "role" ? subject.roleId : null;
    const detail = subject.kind === "user" ? "user" : `role:${roleId === null ? "" : subject.name}`;
    const cleaned = cleanReason(reason);
    const [{ id }] = await ctx.db.insert(viewAs).values({ actorId: actor.user.id, sessionId, targetId, roleId, mode: subject.kind, startedAt, expiresAt, detail, reason: cleaned }).returning({ id: viewAs.id });
    await logAccess(ctx, { actorId: actor.user.id, targetId: targetId ?? "", roleId, change: "viewAsStarted", from: String(minutes), to: cleaned, detail, viewAs: { id, targetId: targetId ?? "", detail } });
    return { expiresAt, home: subject.kind === "user" && subject.category === "participant" ? "league" as const : "dashboard" as const };
  },
});

export const stop = mutation({ args: t.Object({}), handler: stopSessionView });

export const current = query({
  args: t.Object({}),
  handler: async (ctx) => {
    if (!ctx.identity?.sessionId) return null;
    const view = await activeSessionView(ctx.db, ctx.identity.sessionId);
    if (!view || view.actorId !== ctx.identity.subject) return null;
    const subject = await viewSubject(ctx, view.mode === "role" ? { kind: "role", roleId: view.roleId } : { kind: "user", ownerId: view.targetId ?? "" });
    return {
      mode: view.mode, kind: subject?.kind === "user" ? subject.category : "role" as const,
      name: subject?.name ?? (view.mode === "role" ? view.detail.slice(5) : "Akun yang sudah dihapus"),
      startedAt: view.startedAt, expiresAt: view.expiresAt, reason: view.reason, allowed: await permittedView(ctx, view, subject),
    };
  },
});
