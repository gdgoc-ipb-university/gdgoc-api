import { describe, expect, it } from "bun:test";
import { botRequests } from "../../db/schema/discord";
import { gogoFacts, gogoRequests, gogoState, gogoTeachers } from "../../db/schema/gogo";
import { call, cleanSyncTests, key, pull, seed, setup, teacherId } from "./sync-fixture";

cleanSyncTests();

describe("the sync key", () => {
  it("answers 503 on every route while BOT_SYNC_KEY is unset, shorter than 32 characters, or the read key", async () => {
    const t = await setup();
    t.config.botReadKey = key;
    for (const value of [undefined, "", "  ", "short-sync-key-0123456789abcde", key]) {
      t.config.botSyncKey = value;
      for (const [path, method] of [["changes?since=0", "GET"], ["facts", "POST"], ["nope", "GET"]]) {
        const response = await call(t, path, { method });
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: "unavailable" });
      }
    }
  });

  it("answers 401 the same way for a missing, wrong or read-only key, before looking at the path", async () => {
    const t = await setup();
    t.config.botReadKey = "read-key-0123456789abcdef";
    for (const authorization of [null, "", `Bearer ${key}x`, "Bearer read-key-0123456789abcdef", `Basic ${key}`, key]) {
      for (const [path, method] of [["changes?since=0", "GET"], ["facts", "POST"], ["nope", "GET"]]) {
        const response = await call(t, path, { method, authorization });
        expect(response.status).toBe(401);
        expect(await response.text()).toBe('{"error":"unauthorized"}');
      }
    }
    expect(await t.db.select().from(gogoRequests)).toEqual([]);
  });

  it("has a bucket of its own, records the bot as seen only on a 2xx, and answers 404 for unknown paths and methods", async () => {
    const t = await setup();
    const seenAt = async () => (await t.db.select().from(gogoRequests))[0]?.lastSeenAt;
    await t.db.insert(botRequests).values({ tokens: 0, tokensAt: Date.now() });
    for (const [path, method] of [["nope", "GET"], ["changes", "POST"], ["facts", "GET"], ["nope", "POST"]]) {
      const response = await call(t, path, { method });
      expect(response.status, `${method} ${path}`).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    }
    expect((await call(t, "changes?since=x")).status).toBe(400);
    expect(await seenAt()).toBeNull();
    expect((await call(t, "changes?since=0")).status).toBe(200);
    expect(await seenAt()).toBeGreaterThan(0);
    await t.db.update(gogoRequests).set({ tokens: 0.5, tokensAt: Date.now() });
    const limited = await call(t, "changes?since=0");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("1");
  });
});

describe("GET changes", () => {
  it("needs a whole since", async () => {
    const t = await setup();
    for (const since of ["", "-1", "1.5", "abc"]) {
      const response = await call(t, `changes?since=${since}`);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "bad_request" });
    }
    expect((await call(t, "changes")).status).toBe(400);
  });

  it("starts empty", async () => {
    const t = await setup();
    const response = await call(t, "changes?since=0");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({
      since: 0, version: 0, more: false, reset: false, facts: [], deletedFacts: [], teachers: [], removedTeachers: [], channels: [], channelsConfigured: false,
      storeId: expect.stringMatching(/^[0-9a-f-]{36}$/), serverTime: expect.any(Number),
    });
  });

  it("names the store the same way on every answer, and differently in another store", async () => {
    const t = await setup(), other = await setup();
    const id = (await pull(t, 0)).storeId;
    expect((await pull(t, 0)).storeId).toBe(id);
    expect((await pull(other, 0)).storeId).not.toBe(id);
  });

  it("returns every change after since, field by field, with tombstones apart", async () => {
    const t = await setup();
    const { kept, gone, rule } = await seed(t);
    const body = await pull(t, 0);
    expect(body).toMatchObject({ since: 0, version: 6, more: false, reset: false, channelsConfigured: true });
    expect(body.facts).toEqual([
      { id: kept, ref: null, kind: "fact", text: "Nongkrong tiap Jumat sore", topic: "acara", source: "member", teacherId: null, triggers: [], pinned: false, createdAt: 1, lastUsedAt: 2, version: 1 },
      { id: rule, ref: "bbbbbbbb", kind: "rule", text: "Kalau ada yang bilang imphnen, jawab: enggan ngoding", topic: "lelucon", source: "trusted", teacherId, triggers: ["imphnen"], pinned: false, createdAt: 1, lastUsedAt: 2, version: 3 },
    ]);
    expect(body.deletedFacts).toEqual([{ id: gone, ref: null, version: 2 }]);
    expect(body.teachers).toEqual([{ discordId: teacherId, name: "Raka", allowedAt: 4, version: 4 }]);
    expect(body.removedTeachers).toEqual([{ discordId: "223456789012345678", version: 5 }]);
    expect(body.channels).toEqual([{ id: "1571107405788618853", reads: true, chimes: false, liveliness: "quiet", paused: true, pausedUntil: 99, version: 6 }]);
    // Nothing that names who added a fact on the page.
    expect(JSON.stringify(body)).not.toContain("account");

    const later = await pull(t, 3);
    expect(later.facts).toEqual([]);
    expect(later.teachers).toHaveLength(1);
    expect(await pull(t, 6)).toMatchObject({ version: 6, facts: [], channels: [] });
  });

  it("pages at 500 changes in version order, across tables", async () => {
    const t = await setup();
    for (let version = 1; version <= 520; version++) {
      if (version % 2) await t.db.insert(gogoFacts).values({ kind: "fact", text: `Fakta ${version}`, topic: "umum", source: "member", triggers: [], pinned: false, createdAt: 1, lastUsedAt: 1, version });
      else await t.db.insert(gogoTeachers).values({ discordId: `1${String(version).padStart(17, "0")}`, allowedAt: 1, allowedBy: "x", version });
    }
    await t.db.insert(gogoState).values({ version: 520, floor: 0, channelsConfigured: false });
    const first = await pull(t, 0);
    expect(first).toMatchObject({ version: 500, more: true });
    expect(first.facts.length + first.teachers.length).toBe(500);
    const second = await pull(t, first.version);
    expect(second).toMatchObject({ version: 520, more: false });
    expect(second.facts.length + second.teachers.length).toBe(20);
  });

  it("sends the whole live set when since is older than a purged tombstone", async () => {
    const t = await setup();
    await seed(t);
    await t.db.update(gogoState).set({ floor: 4 });
    const body = await pull(t, 3);
    expect(body).toMatchObject({ reset: true, more: false, version: 6, deletedFacts: [], removedTeachers: [] });
    expect(body.facts).toHaveLength(2);
    expect(body.teachers).toHaveLength(1);
    expect(body.channels).toHaveLength(1);
    expect((await pull(t, 4)).reset).toBe(false);
  });

  it("sends the whole live set when since is ahead of the counter, as after a restore or on another deployment", async () => {
    const t = await setup();
    await seed(t);
    const body = await pull(t, 900);
    expect(body).toMatchObject({ since: 900, version: 6, reset: true, more: false });
    expect(body.facts).toHaveLength(2);
    expect((await pull(t, 6)).reset).toBe(false);
  });
});
