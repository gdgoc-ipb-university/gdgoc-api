import { t } from "elysia";
import { action, mutation } from "../../functions";
import { documentFile } from "./document-file";
import { downloadUrl, openFile } from "./file-open";
import { withdrawalFile } from "./withdrawal-file";
import { workFile } from "./work-file";

const uploadAccess = mutation({ internal: true, args: t.Object({ uploadId: t.String() }),
  handler: (ctx, { uploadId }) => openFile(ctx, workFile, uploadId, "Berkas ini tidak ditemukan.") });
const documentAccess = mutation({ internal: true, args: t.Object({ documentId: t.String(), preview: t.Optional(t.Boolean()) }),
  handler: (ctx, { documentId, preview }) => openFile(ctx, documentFile, documentId, "Dokumen ini tidak ditemukan.", preview) });
const withdrawalAccess = mutation({ internal: true, args: t.Object({ withdrawalId: t.String() }),
  handler: (ctx, { withdrawalId }) => openFile(ctx, withdrawalFile, withdrawalId, "Pengajuan ini tidak ditemukan.") });

export const uploadDownload = action({ args: uploadAccess.args,
  handler: async (ctx, args) => downloadUrl(ctx, await ctx.runMutation(uploadAccess, args)) });
export const documentDownload = action({ args: documentAccess.args,
  handler: async (ctx, args) => downloadUrl(ctx, await ctx.runMutation(documentAccess, args)) });
export const withdrawalDownload = action({ args: withdrawalAccess.args,
  handler: async (ctx, args) => downloadUrl(ctx, await ctx.runMutation(withdrawalAccess, args)) });

/** Compare definitions, not a route name or an opt-out flag another mutation could reuse. */
export function isFileDownload(fn: unknown) {
  return fn === uploadDownload || fn === documentDownload || fn === withdrawalDownload
    || fn === uploadAccess || fn === documentAccess || fn === withdrawalAccess;
}
