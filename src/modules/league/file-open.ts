import { signedUrlSeconds } from "../../../packages/shared/src/lib/league-submission";
import { attachment, inline, presign } from "../../../packages/shared/src/lib/s3-sign";
import { ApiError, viewReadOnly, type MutationCtx } from "../../functions";
import { logAccess } from "../access/access-log";
import { accountAccess, type AccountAccess, viewedAccess } from "../access/permissions";
import { activeSessionView } from "../access/session-view";

export type OpenFile = { key: string; name: string; audit: {
  change: "leagueFileDownload" | "leagueDocumentDownload" | "leagueWithdrawalDownload"; targetId: string; from: string;
} | null };
type FilePolicy = (ctx: MutationCtx, caller: AccountAccess, id: string, viewing: boolean) => Promise<OpenFile>;

/** Only server-selected policies supply the bucket key. The URL is returned only after the audit transaction commits. */
export async function openFile(ctx: MutationCtx, policy: FilePolicy, id: string, gone: string, preview = false) {
  const real = ctx.identity && await accountAccess(ctx, ctx.identity.subject);
  if (!real?.user.emailVerified) throw new ApiError("NOT_FOUND", gone, 404);
  const view = ctx.identity?.sessionId ? await activeSessionView(ctx.db, ctx.identity.sessionId) : null;
  const caller = view ? await viewedAccess(ctx, real, view) : real;
  if (!caller) throw viewReadOnly();
  if (!caller.active || !caller.user.emailVerified || id.includes("\0")) throw new ApiError("NOT_FOUND", gone, 404);
  const { key, name, audit } = await policy(ctx, caller, id, !!view);
  if (view && !audit) throw viewReadOnly();
  if (!ctx.config.leagueBucket) throw new ApiError("UPLOADS_OFF", "Penyimpanan berkas belum siap.", 503);
  const url = await presign(ctx.config.leagueBucket, { method: "GET", key, expiresIn: signedUrlSeconds, now: Date.now(),
    query: { "response-content-disposition": (preview ? inline : attachment)(name) } });
  if (audit) await logAccess(ctx, { ...audit, actorId: real.user.id, to: name,
    viewAs: view ? { id: view.id, targetId: view.targetId ?? "", detail: view.detail } : null });
  return url;
}
