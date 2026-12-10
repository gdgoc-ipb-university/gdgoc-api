import type { FactKind } from "./gogo";

/**
 * Gogo's memory searched by meaning (gdgoc-bot#159, #489, docs/GOGO.md): the parts with no database. Text is embedded
 * by Voyage AI's `voyage-4`, always in a request body, never in a URL.
 */

export const voyageUrl = "https://api.voyageai.com/v1/embeddings";
export const voyageModel = "voyage-4";
/** voyage-4's default size; the vector index is declared with it. */
export const dimensions = 1024;
/** Inputs in one embedding request: Voyage takes up to 1,000, and a fact is at most about 260 characters. */
export const embedBatch = 96;
export const voyageTimeoutMs = 10_000;
/** After a failed embedding run, the next tries; the daily run catches what's still left. */
export const retryDelaysMs = [60_000, 5 * 60_000, 30 * 60_000] as const;

/** The search request: a JSON body of at most this many bytes, a query of 1 to this many characters. */
export const searchBodyLimit = 4 * 1024;
export const queryLimit = 300;
export const defaultResults = 5;
export const maxResults = 10;
/** How many candidates each kind of match brings before they're merged. */
export const candidates = 16;
/** Convex's full-text search takes at most 16 terms. */
const searchTerms = 16;
/**
 * A match by meaning below this cosine score is left out. On the live check in `gogo-memory.live.test.ts`, voyage-4
 * scored every right fact for a paraphrased question 0.37 or more, and no fact above 0.28 for an unrelated question.
 */
export const meaningFloor = 0.33;

export type InputType = "document" | "query";

/**
 * The text a fact is embedded as: its topic unless it's the default, its text, and a rule's trigger words. When this
 * changes, the fact is embedded again.
 */
export function embedText(fact: { kind: FactKind; text: string; topic: string; triggers: readonly string[] }) {
  const topic = fact.topic && fact.topic !== "umum" ? `${fact.topic}: ` : "";
  const triggers = fact.kind === "rule" && fact.triggers.length ? ` (kata pemicu: ${fact.triggers.join(", ")})` : "";
  return `${topic}${fact.text}${triggers}`;
}

/** Why an embedding failed, without the text or the key: `key` (401/403), `limit` (429), `server`, `network`, `invalid`. */
export class VoyageError extends Error {
  constructor(readonly kind: "key" | "limit" | "server" | "network" | "invalid", detail: string) {
    super(`Voyage ${kind}: ${detail}`);
    this.name = "VoyageError";
  }
}

/** One vector per input, in order. Throws a `VoyageError` on any failure. */
export async function embed(inputs: readonly string[], inputType: InputType, key: string, fetchImpl: typeof fetch = fetch): Promise<number[][]> {
  let response: Response;
  try {
    response = await fetchImpl(voyageUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ input: inputs, model: voyageModel, input_type: inputType, output_dimension: dimensions }),
      signal: AbortSignal.timeout(voyageTimeoutMs),
    });
  } catch {
    throw new VoyageError("network", "no answer");
  }
  if (!response.ok) {
    const kind = response.status === 401 || response.status === 403 ? "key" : response.status === 429 ? "limit" : response.status >= 500 ? "server" : "invalid";
    throw new VoyageError(kind, `answered ${response.status}`);
  }
  const body: unknown = await response.json().catch(() => null);
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data) || data.length !== inputs.length) throw new VoyageError("invalid", "unexpected response");
  const vectors: number[][] = new Array(inputs.length);
  for (const item of data as { index?: unknown; embedding?: unknown }[]) {
    const { index, embedding } = item ?? {};
    if (typeof index !== "number" || !Array.isArray(embedding) || embedding.length !== dimensions || !embedding.every((n) => typeof n === "number")) {
      throw new VoyageError("invalid", "unexpected embedding");
    }
    vectors[index] = embedding as number[];
  }
  if (vectors.some((vector) => !vector)) throw new VoyageError("invalid", "missing embedding");
  return vectors;
}

export type SearchRequest = { query: string; limit: number };

/** The search body, or why it's refused. */
export function parseSearch(body: unknown): SearchRequest | string {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return "body must be a JSON object";
  const { query, limit } = body as Record<string, unknown>;
  if (typeof query !== "string" || !query.trim()) return "query must be a non-empty string";
  const trimmed = query.trim().replace(/\s+/g, " ");
  if (trimmed.length > queryLimit) return `query must be at most ${queryLimit} characters`;
  if (limit === undefined) return { query: trimmed, limit: defaultResults };
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > maxResults) return `limit must be a whole number from 1 to ${maxResults}`;
  return { query: trimmed, limit };
}

/** The query as full-text search takes it: at most 16 terms. */
export function wordsQuery(query: string) {
  return query.split(" ").slice(0, searchTerms).join(" ");
}

export type Ranked<Id> = { id: Id; score: number | null; match: "meaning" | "words" | "both" };

/**
 * Merges the matches by meaning (best first, with their scores) and by words (best first) by reciprocal rank, so a
 * fact both find comes first, and keeps `limit`. A fact found only by its words has no score.
 */
export function fuse<Id extends string>(meaning: readonly { id: Id; score: number }[], words: readonly Id[], limit: number): Ranked<Id>[] {
  const ranked = new Map<Id, Ranked<Id> & { weight: number }>();
  meaning.forEach(({ id, score }, rank) => ranked.set(id, { id, score, match: "meaning", weight: 1 / (60 + rank) }));
  words.forEach((id, rank) => {
    const seen = ranked.get(id);
    if (seen) ranked.set(id, { ...seen, match: "both", weight: seen.weight + 1 / (60 + rank) });
    else ranked.set(id, { id, score: null, match: "words", weight: 1 / (60 + rank) });
  });
  return [...ranked.values()].sort((a, b) => b.weight - a.weight).slice(0, limit).map(({ id, score, match }) => ({ id, score, match }));
}
