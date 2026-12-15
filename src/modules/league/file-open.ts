import { signedUrlSeconds } from "../../../packages/shared/src/lib/league-submission";
import { attachment, inline, presign } from "../../../packages/shared/src/lib/s3-sign";
import { ApiError, viewReadOnly, type ActionCtx, type MutationCtx } from "../../functions";
import { putPrivate, temporaryKey } from "./objects";
import { logAccess } from "../access/access-log";
import { accountAccess, type AccountAccess, viewedAccess } from "../access/permissions";
import { activeSessionView } from "../access/session-view";

export type OpenFile = { key: string; name: string; code: string; audit: {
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
  const { key, name, code, audit } = await policy(ctx, caller, id, !!view);
  if (view && !audit) throw viewReadOnly();
  if (!ctx.config.leagueBucket) throw new ApiError("UPLOADS_OFF", "Penyimpanan berkas belum siap.", 503);
  // Legacy paths contain the judging code. Never hand those paths to a participant, including during a view.
  const alias = (!audit || view) && key.includes(`/${code}/`) ? await temporaryKey(ctx, "download") : null;
  if (audit) await logAccess(ctx, { ...audit, actorId: real.user.id, to: name,
    viewAs: view ? { id: view.id, targetId: view.targetId ?? "", detail: view.detail } : null });
  return { key, alias, disposition: (preview ? inline : attachment)(name) };
}

type Download = { key: string; alias: string | null; disposition: string };

/** No storage request runs inside the serializable audit transaction. Legacy originals stay in place. */
export async function downloadUrl(ctx: ActionCtx, { key, alias, disposition }: Download) {
  const bucket = ctx.config.leagueBucket!; // checked by openFile before logging
  if (alias) {
    const source = await presign(bucket, { method: "GET", key, expiresIn: 60, now: Date.now() });
    const response = await fetch(source, { redirect: "error" }).catch(() => null);
    if (!response?.ok) throw new ApiError("RETRY", "Berkas belum bisa dibuka. Coba lagi.", 503);
    await putPrivate(bucket, alias, new Uint8Array(await response.arrayBuffer()), response.headers.get("content-type") ?? "application/octet-stream");
  }
  return presign(bucket, { method: "GET", key: alias ?? key, expiresIn: signedUrlSeconds, now: Date.now(),
    query: { "response-content-disposition": disposition } });
}
