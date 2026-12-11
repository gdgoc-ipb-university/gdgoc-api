import { t } from "elysia";
import { mutation } from "../../functions";
import { documentFile } from "./document-file";
import { openFile } from "./file-open";
import { withdrawalFile } from "./withdrawal-file";
import { workFile } from "./work-file";

export const uploadDownload = mutation({ args: t.Object({ uploadId: t.String() }),
  handler: (ctx, { uploadId }) => openFile(ctx, workFile, uploadId, "Berkas ini tidak ditemukan.") });
export const documentDownload = mutation({ args: t.Object({ documentId: t.String(), preview: t.Optional(t.Boolean()) }),
  handler: (ctx, { documentId, preview }) => openFile(ctx, documentFile, documentId, "Dokumen ini tidak ditemukan.", preview) });
export const withdrawalDownload = mutation({ args: t.Object({ withdrawalId: t.String() }),
  handler: (ctx, { withdrawalId }) => openFile(ctx, withdrawalFile, withdrawalId, "Pengajuan ini tidak ditemukan.") });

/** Compare definitions, not a route name or an opt-out flag another mutation could reuse. */
export function isFileDownload(fn: unknown) {
  return fn === uploadDownload || fn === documentDownload || fn === withdrawalDownload;
}
