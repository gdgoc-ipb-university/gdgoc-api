import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Elysia } from "elysia";
import { dimensions, embedText, voyageUrl } from "../../../packages/shared/src/lib/gogo-memory";
import type { Fact } from "../../../packages/shared/src/lib/gogo";
import { testConfig } from "../../../test/config";
import { type TestDatabase, testDatabase } from "../../../test/db";
import { createApp } from "../../app";
import { botRequests } from "../../db/schema/discord";
import { gogoFacts, gogoFactVectors } from "../../db/schema/gogo";
import { memoryRoutes } from "./search";

type SearchResult = { matches: { id: string; text: string; match: string; score: number | null }[]; meaning: boolean };
const readKey = "bot-key-0123456789abcdef", teacherId = "123456789012345678";
const meanings = [["jumat", "weekly", "mingguan", "ngoding bareng"], ["tim", "partner", "teammate"], ["imphnen", "malas"]];
const vectorFor = (text: string) => {
  const axis = meanings.findIndex((words) => words.some((word) => text.toLowerCase().includes(word)));
  return Array.from({ length: dimensions }, (_, i) => (i === (axis < 0 ? dimensions - 1 : axis) ? 1 : 0));
};
const plain = (text: string, topic = "acara"): Fact => ({ kind: "fact", text, topic, source: "member", teacherId: null, triggers: [] });
const rule: Fact = { kind: "rule", text: "Kalau ada yang bilang imphnen, jawab: enggan ngoding", topic: "lelucon", source: "trusted", teacherId, triggers: ["imphnen"] };
let database: TestDatabase;
beforeEach(async () => { database = await testDatabase(); });
afterEach(async () => { await database.drop(); });

async function world() {
  const { db } = database;
  const fake = { down: false, stalled: false, calls: [] as { url: string; body: unknown }[] };
  const voyage = (async (url: RequestInfo | URL, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    fake.calls.push({ url: String(url), body });
    if (fake.stalled) {
      const { promise, reject } = Promise.withResolvers<Response>();
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      return promise;
    }
    if (fake.down) return new Response("down", { status: 503 });
    return Response.json({ data: body.input.map((text: string, index: number) => ({ index, embedding: vectorFor(text) })) });
  }) as typeof fetch;
  const facts = [
    plain("Komunitas sepakat ngoding bareng tiap Jumat sore di perpustakaan"),
    plain("Channel cari-tim dipakai untuk mencari anggota tim lomba", "channel"),
    rule, plain("Fakta lama soal Jumat yang sudah dihapus"), plain("Sudah disunting"),
  ];
  const inserted = await db.insert(gogoFacts).values(facts.map((fact, i) => ({
    ...fact, createdAt: 1, lastUsedAt: 2, version: i + 1, pinned: false, deletedAt: i === 3 ? 1 : null,
  }))).returning();
  await db.insert(gogoFactVectors).values(inserted.map((fact, i) => {
    const text = i === 4 ? "Jumat" : embedText(fact);
    return { factId: fact.id, text, embedding: vectorFor(text) };
  }));
  const config = testConfig({ BOT_READ_KEY: readKey, VOYAGE_API_KEY: "fake" });
  const app = new Elysia().use(memoryRoutes({ db, config }, voyage));
  const search = (body: unknown, authorization = `Bearer ${readKey}`) =>
    app.handle(new Request("http://localhost/bot/v1/memory/search", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { authorization, "content-type": "application/json" } }));
  return { search, fake, config, ids: { jumat: inserted[0].id, team: inserted[1].id, taught: inserted[2].id } };
}

describe("POST /bot/v1/memory/search", () => {
  it("checks the read key and bucket in the assembled app before parsing the body", async () => {
    const { db } = database;
    const config = testConfig();
    const app = createApp({ db, config });
    const call = (authorization: string) => app.handle(new Request("http://localhost/bot/v1/memory/search", {
      method: "POST", body: "{", headers: { authorization, "content-type": "application/json" },
    }));
    expect((await call("Bearer wrong")).status).toBe(503);
    config.botReadKey = readKey;
    expect((await call("Bearer wrong")).status).toBe(401);
    expect(await db.select().from(botRequests)).toHaveLength(0);
    await db.insert(botRequests).values({ tokens: 0, tokensAt: Date.now() + 10000 });
    const refused = await call(`Bearer ${readKey}`);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Retry-After")).toBe("1");
  });
  it("refuses a body that isn't the JSON it takes", async () => {
    const { search } = await world();
    for (const body of ["not json", { query: "" }, { query: "rapat", limit: 50 }]) {
      const response = await search(body);
      expect(response.status).toBe(400);
      expect((await response.json() as Record<string, unknown>).error).toBe("bad_request");
    }
    expect((await search({ query: "x".repeat(5_000) })).status).toBe(413);
  });

  it("finds a fact by meaning, sends the query as a query in the body, and returns only the allowed fields", async () => {
    const { search, fake, ids } = await world();
    const response = await search({ query: "What did the server decide about weekly meetups?", limit: 3 });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json() as Record<string, unknown>;
    expect(fake.calls).toEqual([{ url: voyageUrl, body: { input: ["What did the server decide about weekly meetups?"], model: "voyage-4", input_type: "query", output_dimension: 1024 } }]);
    expect(body.meaning).toBe(true);
    expect(Object.keys(body).sort()).toEqual(["matches", "meaning", "serverTime"]);
    expect(body.matches).toEqual([{
      id: ids.jumat, kind: "fact", topic: "acara", text: "Komunitas sepakat ngoding bareng tiap Jumat sore di perpustakaan", triggers: [], source: "member", pinned: false, score: 1, match: "meaning",
    }]);
  });

  it("finds a rule by its words too, without its teacher's Discord id", async () => {
    const { search, ids } = await world();
    const body = await (await search({ query: "imphnen" })).json() as SearchResult;
    expect(body.matches[0]).toMatchObject({ id: ids.taught, kind: "rule", match: "both", triggers: ["imphnen"], source: "trusted" });
    expect(JSON.stringify(body)).not.toContain(teacherId);
  });

  it("never returns a deleted fact, even with its vector left behind", async () => {
    const { search } = await world();
    const body = await (await search({ query: "Jumat", limit: 10 })).json() as SearchResult;
    expect(body.matches.map((match) => match.text)).toEqual(["Komunitas sepakat ngoding bareng tiap Jumat sore di perpustakaan"]);
  });

  it("answers with words before the bot's five-second deadline when embeddings stall", async () => {
    const { search, fake, ids } = await world();
    fake.stalled = true;
    const body = await (await search({ query: "imphnen" })).json() as SearchResult;
    expect(body.meaning).toBe(false);
    expect(body.matches).toMatchObject([{ id: ids.taught, match: "words" }]);
  }, 5_000);

  it("falls back to words when Voyage is down or unset, and logs no query text", async () => {
    const { search, fake, ids, config } = await world();
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      fake.down = true;
      let body = await (await search({ query: "anggota tim lomba rahasia" })).json() as SearchResult;
      expect(body.meaning).toBe(false);
      expect(body.matches.map((match) => [match.id, match.match, match.score])).toEqual([[ids.team, "words", null]]);
      expect(warn.mock.calls.flat().join(" ")).not.toMatch(/rahasia|anggota/);
      config.voyageApiKey = undefined;
      body = await (await search({ query: "perpustakaan" })).json() as SearchResult;
      expect(body).toMatchObject({ meaning: false, matches: [{ id: ids.jumat, match: "words" }] });
    } finally { warn.mockRestore(); }
  });

  it("leaves out matches by meaning below the floor", async () => {
    const { search } = await world();
    const body = await (await search({ query: "resep nasi goreng" })).json() as SearchResult;
    expect(body).toMatchObject({ meaning: true, matches: [] });
  });
});
