import { and, cosineDistance, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { Elysia, t } from "elysia";
import {
  candidates, embed, embedText, fuse, meaningFloor, parseSearch, searchBodyLimit, VoyageError, wordsQuery,
} from "../../../packages/shared/src/lib/gogo-memory";
import { gogoFacts as facts, gogoFactVectors as vectors } from "../../db/schema/gogo";
import { type FunctionDeps, query, runQuery } from "../../functions";
import { reply, serveRead } from "../bot/access";
import type { FactRow } from "./store";

function matchView(fact: FactRow, score: number | null, match: "meaning" | "words" | "both") {
  return {
    id: fact.id, kind: fact.kind, topic: fact.topic, text: fact.text, triggers: fact.triggers, source: fact.source, pinned: fact.pinned,
    score: score === null ? null : Math.round(score * 1000) / 1000, match,
  };
}

export const nearest = query({
  internal: true,
  args: t.Object({ vector: t.Array(t.Number()) }),
  handler: async ({ db }, { vector }) => {
    const distance = cosineDistance(vectors.embedding, vector);
    // Order directly on cosine distance so pgvector can use the HNSW index.
    const rows = await db.select({ id: vectors.id, distance }).from(vectors).orderBy(distance).limit(candidates);
    return rows.map(({ id, distance }) => ({ id, score: 1 - Number(distance) })).filter(({ score }) => score >= meaningFloor);
  },
});

export const resolve = query({
  internal: true,
  args: t.Object({ meaning: t.Array(t.Object({ id: t.String(), score: t.Number() })), query: t.String(), limit: t.Number() }),
  handler: async ({ db }, { meaning, query, limit }) => {
    const found = new Map<string, FactRow>();
    const byMeaning: { id: string; score: number }[] = [];
    if (meaning.length) {
      const rows = await db.select({ id: vectors.id, text: vectors.text, fact: facts }).from(vectors)
        .innerJoin(facts, eq(facts.id, vectors.factId)).where(and(isNull(facts.deletedAt), inArray(vectors.id, meaning.map((hit) => hit.id))));
      const hits = new Map(rows.map((row) => [row.id, row]));
      for (const { id, score } of meaning) {
        const hit = hits.get(id);
        if (!hit || embedText(hit.fact) !== hit.text) continue;
        found.set(hit.fact.id, hit.fact);
        byMeaning.push({ id: hit.fact.id, score });
      }
    }
    const words = wordsQuery(query).match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) ?? [];
    const byWords: string[] = [];
    if (words.length) {
      // A question may include words missing from a relevant fact. Match any term, prefix on the last.
      const terms = sql`to_tsquery('simple', ${words.join(" | ") + ":*"})`;
      const text = sql`to_tsvector('simple', ${facts.text})`;
      const rows = await db.select().from(facts).where(and(isNull(facts.deletedAt), sql`${text} @@ ${terms}`))
        .orderBy(desc(sql`ts_rank_cd(${text}, ${terms})`), desc(facts.creationTime), desc(facts.id)).limit(candidates);
      for (const fact of rows) {
        found.set(fact.id, fact);
        byWords.push(fact.id);
      }
    }
    return fuse(byMeaning, byWords, limit).map(({ id, score, match }) => matchView(found.get(id)!, score, match));
  },
});

async function search(deps: FunctionDeps, request: Request, fetchImpl: typeof fetch) {
  const raw = await request.arrayBuffer();
  if (raw.byteLength > searchBodyLimit) return reply(413, { error: "too_large", message: `the body must be at most ${searchBodyLimit} bytes` });
  let body: unknown;
  try { body = JSON.parse(new TextDecoder().decode(raw)); }
  catch { return reply(400, { error: "bad_request", message: "the body must be JSON" }); }
  const parsed = parseSearch(body);
  if (typeof parsed === "string") return reply(400, { error: "bad_request", message: parsed });
  const key = deps.config.voyageApiKey;
  let meaning: { id: string; score: number }[] = [];
  let byMeaning = false;
  if (key) {
    try {
      // The bot gives the whole request five seconds. Leave room for SQL and the words-only fallback.
      const queryFetch = ((url, init) => fetchImpl(url, { ...init, signal: AbortSignal.timeout(3_000) })) as typeof fetch;
      const [vector] = await embed([parsed.query], "query", key, queryFetch);
      meaning = await runQuery(deps, null, nearest, { vector });
      byMeaning = true;
    } catch (error) {
      console.warn(`gogo memory: search by meaning failed (${error instanceof VoyageError ? error.kind : "unknown"}), words only`);
    }
  }
  const matches = await runQuery(deps, null, resolve, { meaning, ...parsed });
  return reply(200, { matches, meaning: byMeaning, serverTime: Date.now() });
}

export const memoryRoutes = (deps: FunctionDeps, fetchImpl = fetch) => new Elysia()
  .post("/bot/v1/memory/search", serveRead(deps, (request) => search(deps, request, fetchImpl)), {
    parse: "none", detail: { tags: ["Bot"], summary: "Search Gogo memory with the bot read key" },
  });
