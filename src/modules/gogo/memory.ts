import { and, eq, isNull, notExists } from "drizzle-orm";
import { t } from "elysia";
import { embed, embedBatch, embedText, retryDelaysMs, VoyageError } from "../../../packages/shared/src/lib/gogo-memory";
import { gogoFacts as facts, gogoFactVectors as vectors } from "../../db/schema/gogo";
import { mutation, query, runMutation, runQuery } from "../../functions";
import type { JobCtx } from "../../jobs/handlers";
import { forgetVector } from "./store";

export const missing = query({
  internal: true,
  args: t.Object({ limit: t.Integer({ minimum: 1 }) }),
  handler: async ({ db }, { limit }) => {
    // The live fact set has a hard cap. Compare the exact shared embedText, without transferring the vectors.
    const rows = await db.select({ fact: facts, previous: vectors.text }).from(facts)
      .leftJoin(vectors, eq(vectors.factId, facts.id)).where(isNull(facts.deletedAt))
      .orderBy(facts.creationTime, facts.version, facts.id);
    const out = [];
    for (const { fact, previous } of rows) {
      const text = embedText(fact);
      if (text !== previous) out.push({ factId: fact.id, text });
      if (out.length === limit) break;
    }
    return out;
  },
});

export const store = mutation({
  internal: true,
  args: t.Object({ vectors: t.Array(t.Object({ factId: t.String(), text: t.String(), embedding: t.Array(t.Number()) })) }),
  handler: async (ctx, args) => {
    let stored = 0;
    for (const item of args.vectors) {
      const [fact] = await ctx.db.select().from(facts).where(eq(facts.id, item.factId));
      if (!fact || fact.deletedAt !== null || embedText(fact) !== item.text) continue;
      await forgetVector(ctx, item.factId);
      await ctx.db.insert(vectors).values(item);
      stored++;
    }
    return stored;
  },
});

export const dropOrphans = mutation({
  internal: true,
  args: t.Object({}),
  handler: async ({ db }) => {
    const live = db.select({ id: facts.id }).from(facts).where(and(eq(facts.id, vectors.factId), isNull(facts.deletedAt)));
    return (await db.delete(vectors).where(notExists(live)).returning({ id: vectors.id })).length;
  },
});

/** Fetch between transactions. The writer rechecks the fact in case staff edited it during the call. */
export async function embedMissing(ctx: JobCtx, { attempt = 0 }: Record<string, unknown>, fetchImpl = fetch) {
  const key = ctx.config.voyageApiKey;
  let embedded = 0;
  if (!key) return { embedded, skipped: "VOYAGE_API_KEY is not set" };
  while (!ctx.signal.aborted) {
    const batch = await runQuery(ctx, null, missing, { limit: embedBatch });
    if (!batch.length) break;
    let result: number[][];
    try {
      result = await embed(batch.map((item) => item.text), "document", key, fetchImpl);
    } catch (error) {
      const kind = error instanceof VoyageError ? error.kind : "unknown";
      const delay = typeof attempt === "number" ? retryDelaysMs[attempt] : undefined;
      console.warn(`gogo memory: embedding failed (${kind}), ${delay === undefined ? "left for the daily run" : `retrying in ${delay / 60_000} min`}`);
      if (delay !== undefined) {
        if (!ctx.boss) throw new Error("The embedding retry requires a queue");
        await ctx.boss.send("gogoMemory.embedMissing", { attempt: Number(attempt) + 1, trigger: "job" }, { startAfter: new Date(Date.now() + delay) });
      }
      return { embedded, failed: kind };
    }
    const stored = await runMutation(ctx, null, store, { vectors: batch.map((item, i) => ({ ...item, embedding: result[i] })) });
    if (!stored) break; // The entire batch changed. Its edits already queued another pass.
    embedded += stored;
  }
  return { embedded };
}

export async function daily(ctx: JobCtx, fetchImpl = fetch) {
  const dropped = await runMutation(ctx, null, dropOrphans, {});
  return { dropped, ...await embedMissing(ctx, { attempt: retryDelaysMs.length }, fetchImpl) };
}
