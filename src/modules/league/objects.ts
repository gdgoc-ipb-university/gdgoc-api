import { t } from "elysia";
import { presign, type BucketConfig } from "../../../packages/shared/src/lib/s3-sign";
import { mutation, type MutationCtx } from "../../functions";
import { fail } from "./writer";

const purge = "leagueDocuments.purge";

/** Only a stamped private snapshot is awaiting verification. A grant or legacy pending row isn't a file. */
export function checkingWork(upload: { status: string; key: string; checkedAt: number | null }) {
  return upload.status === "pending" && upload.checkedAt !== null && upload.key.startsWith("league/verified/");
}

// The browser only writes incoming objects. Purge after its five-minute grant expires, even if it never confirms
// or replays the PUT. A legacy download copy also lives only long enough for its signed GET.
export async function temporaryKey(ctx: MutationCtx, scope: "incoming" | "download") {
  const key = `league/${scope}/${crypto.randomUUID()}`;
  await ctx.scheduler.runAfter(3_600_000, purge, { keys: [key] });
  return key;
}

// Reserve cleanup BEFORE writing. A dropped connection, a lost confirmation race or a refusal during settlement
// leaves the job intact. Only the transaction storing this exact copy may cancel its deletion.
export const reserveCopy = mutation({
  internal: true, args: t.Object({}),
  handler: async (ctx) => {
    const key = `league/verified/${crypto.randomUUID()}`;
    const job = await ctx.scheduler.runAfter(3_600_000, purge, { keys: [key] });
    return { key, job };
  },
});

export const copyArg = t.Optional(t.Object({ key: t.String(), job: t.String() }));
export async function keepCopy(ctx: MutationCtx, copy: { key: string; job: string }) {
  if (await ctx.scheduler.state(purge, copy.job) !== "pending") fail("RETRY", "Unggah ulang berkasmu.");
  await ctx.scheduler.cancel(purge, copy.job);
  return copy.key;
}

export async function putPrivate(bucket: BucketConfig, key: string, bytes: Uint8Array<ArrayBuffer>, type: string) {
  const headers = { "content-type": type, "content-length": String(bytes.byteLength) };
  const url = await presign(bucket, { method: "PUT", key, headers, expiresIn: 60, now: Date.now() });
  const response = await fetch(url, { method: "PUT", headers, body: bytes, redirect: "error" }).catch(() => null);
  if (!response?.ok) fail("RETRY", "Penyimpanan berkas tidak menjawab. Coba lagi.");
}
