// convex/bogorRun.test.ts: signed tickets, submission, the finish line and retention.
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { createHmac } from "node:crypto";
import { ENGINE_VERSION, LIMITS } from "../../../packages/shared/src/lib/bogor-run/engine";
import { packInputs } from "../../../packages/shared/src/lib/bogor-run/leaderboard";
import { type ApiTest, apiTest } from "../../../test/api";
import { testConfig } from "../../../test/config";
import { gameBests, gameRuns, gameStats } from "../../db/schema/bogor-run";
import { memberProfiles } from "../../db/schema/members";
import { jobHandlers } from "../../jobs/handlers";
import { leaderboard } from "./leaderboard";
import { notifyBoard } from "./notice";
import { pruneRuns, RUN_RETENTION } from "./prune";
import { issueRun, submitRun } from "./scores";
import { account, issue, play, SECRET, simMs, submit, T0, tokenFor } from "./testing";
import { fromBase64Url, signToken, verifyToken } from "./token";

const HOUR = 3_600_000;
const toBase64Url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
let t: ApiTest;
beforeEach(async () => {
  t = await apiTest({ BETTER_AUTH_SECRET: SECRET, APPRECIATION_ADMIN_EMAILS: "owner@example.com" });
  setSystemTime(T0);
});
afterEach(async () => { setSystemTime(); await t.database.drop(); });
const runs = () => t.run((db) => db.select().from(gameRuns));

describe("Bogor Run tokens", () => {
  it("issues a fresh signed seed per call, and none without a secret", async () => {
    const first = await issue(t), second = await issue(t);
    expect(first.issuedAt).toBe(T0);
    expect(Number.isInteger(first.seed) && first.seed >= 0 && first.seed <= 0xffffffff).toBe(true);
    expect(first.token).not.toBe(second.token);
    expect(verifyToken(first.token, SECRET)).toEqual({ v: 2, engine: ENGINE_VERSION, seed: first.seed, issuedAt: T0, nonce: expect.stringMatching(/^[\w-]{22}$/) });
    expect((await runs()).length).toBe(0);
    expect(signToken({ v: 2, engine: ENGINE_VERSION, seed: 1, issuedAt: T0, nonce: "n" }, "")).toBeNull();
  });

  it("issues tickets only for this engine version", async () => {
    expect(await t.mutation(issueRun, { engine: ENGINE_VERSION + 1 })).toEqual({ outdated: true });
    expect(await t.mutation(issueRun, { engine: ENGINE_VERSION - 1 })).toEqual({ outdated: true });
    // Clients from before the engine version send none: they ran engine 1, which this still is.
    // Past engine 1 they get null and keep playing unranked, as they would without a secret.
    const legacy = await t.mutation(issueRun, {});
    const token = legacy && "token" in legacy ? legacy.token : undefined;
    expect(token ? verifyToken(token, SECRET)?.engine : null).toBe(ENGINE_VERSION === 1 ? 1 : null);
  });

  it("signs with HMAC-SHA256 under a key derived from the auth secret", async () => {
    const { token } = await tokenFor(7);
    const [body, sig] = token.split(".");
    const key = createHmac("sha256", SECRET).update("gdgoc:bogor-run:token:v1").digest();
    expect(createHmac("sha256", key).update(body).digest("base64url")).toBe(sig);
    expect(verifyToken(token, "rahasia-lain")).toBeNull();
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    for (let n = 0; n <= bytes.length; n++) expect(new Uint8Array(fromBase64Url(toBase64Url(bytes.slice(0, n)))!)).toEqual(bytes.slice(0, n));
    expect(fromBase64Url("AB")).toBeNull(); // Non-zero padding bits: a second spelling of the same byte.
    expect(fromBase64Url("A")).toBeNull();
    expect(fromBase64Url("AA==")).toBeNull();
  });
});

describe("Bogor Run score submission", () => {
  it("accepts a replayed run and reports the player's standing", async () => {
    const rania = await account(t, "rania@example.com", { name: "Rania Putri" });
    const issued = await issue(t);
    const played = play(issued.seed, 20);
    expect(played.score).toBeGreaterThan(300);
    const saved = await submit(rania, issued, played);
    expect(saved).toEqual({
      ok: true, score: played.score,
      week: { key: "2026-09-28", best: played.score, rank: 1, improved: true },
      all: { best: played.score, rank: 1, improved: true },
    });
    expect(await rania.query(leaderboard, { period: "week" })).toEqual({
      key: "2026-09-28", signedIn: true, you: { rank: 1, score: played.score, endTick: played.endTick, hidden: false },
      entries: [{ id: expect.any(String), rank: 1, name: "Rania P.", score: played.score, endTick: played.endTick, you: true }],
    });
    expect(await t.query(leaderboard, { period: "all" })).toMatchObject({
      key: "all", signedIn: false, you: null, entries: [{ name: "Rania P.", you: false }],
    });
    expect(await runs()).toMatchObject([{ ownerId: rania.id, seed: issued.seed, issuedAt: T0, score: played.score, week: "2026-09-28" }]);
  });

  it("accepts long logs packed into a string", async () => {
    const rania = await account(t, "rania@example.com");
    const issued = await issue(t), played = play(issued.seed, 30);
    expect(await submit(rania, issued, played, { inputs: packInputs(played.inputs) })).toMatchObject({ ok: true, score: played.score });
    const next = await issue(t, Date.now()), other = play(next.seed, 5);
    expect(await submit(rania, next, other, { inputs: `${packInputs(other.inputs)},-11` })).toMatchObject({ ok: false, code: "INVALID" });
  });

  it("rejects forged and tampered tokens", async () => {
    const rania = await account(t, "rania@example.com");
    const issued = await issue(t), played = play(issued.seed);
    const [body, sig] = issued.token.split(".");
    const claim = JSON.parse(new TextDecoder().decode(fromBase64Url(body)!));
    const encode = (value: unknown) => toBase64Url(new TextEncoder().encode(JSON.stringify(value)));
    const forged = [
      "", "abc", ".", `${body}.`, `.${sig}`, `${body}.${sig}.${sig}`, `${body}.${sig}=`, `${body}.${sig}AAAA`, `${body} .${sig}`, `${body}.${sig.slice(0, -1)}`,
      `${encode({ ...claim, seed: claim.seed ^ 1 })}.${sig}`, // Another seed under the original signature.
      `${body}.${sig.slice(0, -2)}${sig.at(-2) === "A" ? "B" : "A"}${sig.at(-1)}`,
      signToken(claim, "rahasia-lain")!,
      signToken({ ...claim, v: 3 } as never, SECRET)!,
      signToken({ ...claim, v: 1 } as never, SECRET)!, // v1 tokens carry no engine
      signToken({ v: 2, seed: claim.seed, issuedAt: claim.issuedAt, nonce: claim.nonce, extra: 1 } as never, SECRET)!,
      signToken({ ...claim, engine: 0 }, SECRET)!,
      signToken({ ...claim, engine: 1.5 }, SECRET)!,
      signToken({ ...claim, engine: "1" } as never, SECRET)!,
      signToken({ ...claim, admin: true } as never, SECRET)!,
      signToken({ ...claim, seed: -1 }, SECRET)!,
      signToken({ ...claim, seed: 1.5 }, SECRET)!,
      signToken({ ...claim, issuedAt: "0" } as never, SECRET)!,
      signToken({ ...claim, nonce: "pendek" }, SECRET)!,
      `${body}.${sig}`.padEnd(300, "A"),
    ];
    for (const token of forged) expect(await submit(rania, { ...issued, token }, played), token).toMatchObject({ ok: false, code: "INVALID" });
    expect(await submit(rania, issued, played)).toMatchObject({ ok: true });
  });

  it("accepts tokens issued before engine versions as engine 1, and turns other engines away as OUTDATED", async () => {
    const rania = await account(t, "rania@example.com");
    const nonce = () => crypto.randomUUID().replaceAll("-", "");
    const legacy = { token: signToken({ v: 1, seed: 11, issuedAt: Date.now(), nonce: nonce() } as never, SECRET)!, seed: 11, issuedAt: Date.now() };
    const played = play(11, 10);
    expect(await submit(rania, legacy, played)).toMatchObject(ENGINE_VERSION === 1 ? { ok: true, score: played.score } : { ok: false, code: "OUTDATED" });
    const other = { token: signToken({ v: 2, engine: ENGINE_VERSION + 1, seed: 12, issuedAt: Date.now(), nonce: nonce() }, SECRET)!, seed: 12, issuedAt: Date.now() };
    const stale = play(12, 10);
    expect(await submit(rania, other, stale)).toMatchObject({ ok: false, code: "OUTDATED" });
    expect((await runs()).length).toBe(ENGINE_VERSION === 1 ? 1 : 0);
  });

  it("rejects edited inputs, scores, and end ticks without burning the run", async () => {
    const rania = await account(t, "rania@example.com");
    const issued = await tokenFor(5), played = play(5, 20);
    const { inputs, endTick, score } = played;
    const edits: { inputs?: number[]; endTick?: number; score?: number }[] = [
      { score: score + 1 }, { score: score - 1 }, { score: -1 }, { score: 1.5 }, { score: NaN }, { score: Infinity },
      { endTick: endTick + 1 }, { endTick: endTick - 1 }, { endTick: 0 }, { endTick: -5 }, { endTick: endTick + 0.5 }, { endTick: NaN }, { endTick: 432_001 }, { endTick: 1e12 },
      { inputs: inputs.slice(0, -2) }, { inputs: inputs.slice(2) }, { inputs: [...inputs, endTick - 1] }, { inputs: [...inputs, endTick, 1] },
      { inputs: inputs.map((value, i) => (i === 1 ? 4 : value)) }, { inputs: inputs.map((value, i) => (i === 0 ? -1 : value)) },
      { inputs: inputs.map((value, i) => (i === 2 ? value + 0.5 : value)) }, { inputs: inputs.map((value, i) => (i === 2 ? NaN : value)) },
      { inputs: [inputs[2], inputs[3], inputs[0], inputs[1], ...inputs.slice(4)] }, { inputs: [] },
    ];
    for (const edit of edits) {
      const saved = submit(rania, issued, played, edit);
      // Non-finite numbers fail the API validator before the handler runs.
      if ([edit.score, edit.endTick, ...edit.inputs ?? []].some((n) => n !== undefined && !Number.isFinite(n))) await expect(saved).rejects.toThrow("Invalid argument");
      else expect(await saved, JSON.stringify(edit)).toMatchObject({ ok: false, code: "INVALID" });
    }
    // A score that came from the right seed but a different, longer run still has to be the one claimed.
    const longer = play(5, 25);
    expect(await submit(rania, issued, longer, { score: score })).toMatchObject({ ok: false, code: "INVALID" });
    expect(await runs()).toEqual([]);
    expect(await submit(rania, issued, played)).toMatchObject({ ok: true, score });
  });

  it("rejects runs saved faster than they could be played, and stale ones", async () => {
    const rania = await account(t, "rania@example.com");
    const issued = await issue(t), played = play(issued.seed, 20), ms = simMs(played);
    expect(await submit(rania, issued, played, { lag: -ms })).toMatchObject({ ok: false, code: "TOO_EARLY" });
    expect(await submit(rania, issued, played, { lag: -0.03 * ms - 1001 })).toMatchObject({ ok: false, code: "TOO_EARLY" });
    expect(await submit(rania, issued, played, { lag: 12 * HOUR + 1 })).toMatchObject({ ok: false, code: "EXPIRED" });
    expect(await submit(rania, issued, played, { lag: -0.03 * ms - 999 })).toMatchObject({ ok: true });
    const late = await issue(t, T0 + HOUR);
    expect(await submit(rania, late, play(late.seed), { lag: 12 * HOUR })).toMatchObject({ ok: true });
  });

  it("makes each run single-use: idempotent for its owner, USED for anyone else", async () => {
    const rania = await account(t, "rania@example.com"), bima = await account(t, "bima@example.com");
    const issued = await issue(t), played = play(issued.seed, 20);
    const first = await submit(rania, issued, played);
    expect(await submit(rania, issued, played, { lag: 60_000 })).toEqual(first);
    expect(await submit(rania, issued, played, { score: 999_999, lag: 20 * HOUR })).toEqual(first);
    expect(await submit(bima, issued, played)).toMatchObject({ ok: false, code: "USED" });
    expect(await runs()).toHaveLength(1);
  });

  it("requires a signed-in, active account", async () => {
    const issued = await issue(t), played = play(issued.seed);
    expect(await submit(t, issued, played)).toMatchObject({ ok: false, code: "UNAUTHENTICATED" });
    expect(await submit(await account(t, "unverified@example.com", { verified: false }), issued, played)).toMatchObject({ ok: false, code: "UNAUTHENTICATED" });
    const inactive = await account(t, "inactive@example.com"), owner = await account(t, "owner@example.com");
    await t.run((db) => db.update(memberProfiles).set({ deactivatedAt: Date.now() }));
    expect(await submit(inactive, issued, played)).toMatchObject({ ok: false, code: "DEACTIVATED" });
    expect(await submit(owner, issued, played)).toMatchObject({ ok: true }); // Owners are never deactivated.
    const google = await account(t, "baru@example.com", { name: "Pengunjung Baru Sekali", profile: false });
    const next = await tokenFor(9, Date.now());
    expect(await submit(google, next, play(9))).toMatchObject({ ok: true });
    expect(await t.run((db) => db.select().from(gameBests))).toContainEqual(expect.objectContaining({ name: "Pengunjung S." }));
  });
});

describe("Bogor Run finish line", () => {
  it("saves a run that reaches the hour as finished, after the full hour has passed", async () => {
    const rania = await account(t, "rania@example.com", { name: "Rania Putri" }), bima = await account(t, "bima@example.com", { name: "Bima Sakti" });
    const issued = await issue(t), hour = play(issued.seed, 3700);
    expect(hour.endTick).toBe(LIMITS.maxTicks);
    const ms = simMs(hour);
    expect(await submit(rania, issued, hour, { lag: -0.03 * ms - 1001 })).toMatchObject({ ok: false, code: "TOO_EARLY" });
    expect(await submit(rania, issued, hour, { score: hour.score + 1 })).toMatchObject({ ok: false, code: "INVALID" });
    expect(await submit(rania, issued, hour, { inputs: hour.inputs.slice(0, -40) })).toMatchObject({ ok: false, code: "INVALID" }); // Crashes before the line.
    expect(await submit(rania, issued, hour, { inputs: packInputs(hour.inputs) })).toEqual({
      ok: true, score: hour.score, week: { key: "2026-09-28", best: hour.score, rank: 1, improved: true }, all: { best: hour.score, rank: 1, improved: true },
    });
    // Every finished run scores the same, so the one who finished first stays on top.
    const second = await issue(t, T0 + 60_000), again = play(second.seed, 3700);
    expect(again.score).toBe(hour.score);
    expect(await submit(bima, second, again)).toMatchObject({ ok: true, all: { rank: 1 } });
  }, 60_000);
});

describe("Bogor Run retention", () => {
  it("deletes per-run records after 30 days without reopening their tokens or touching the counters", async () => {
    const rania = await account(t, "rania@example.com");
    const old = await issue(t), oldRun = play(old.seed);
    await submit(rania, old, oldRun);
    setSystemTime(T0 + RUN_RETENTION - HOUR);
    const recent = await issue(t), recentRun = play(recent.seed);
    await submit(rania, recent, recentRun);
    const counts = async () => ({
      runs: (await runs()).length, stats: await t.run((db) => db.select().from(gameStats).orderBy(gameStats.period)),
      bests: await t.run((db) => db.select().from(gameBests).orderBy(gameBests.id)),
    });
    const before = await counts();
    setSystemTime(T0 + RUN_RETENTION + 2 * HOUR);
    await t.mutation(pruneRuns, {});
    const after = await counts();
    expect(after).toEqual({ ...before, runs: 1 });
    expect(await runs()).toMatchObject([{ seed: recent.seed }]);
    // The pruned run's token is long expired, so it cannot be saved twice.
    setSystemTime(T0 + RUN_RETENTION + 3 * HOUR);
    expect(await rania.mutation(submitRun, { token: old.token, inputs: oldRun.inputs, endTick: oldRun.endTick, score: oldRun.score })).toMatchObject({ ok: false, code: "EXPIRED" });
  });

  it("prunes a large backlog in batches", async () => {
    await t.run((db) => db.insert(gameRuns).values(Array.from({ length: 1205 }, (_, i) => ({
      ownerId: "lama", nonce: `n${i}`, seed: i, issuedAt: T0, endTick: 400, score: 50, week: "2026-09-28", submittedAt: T0,
    }))));
    setSystemTime(T0 + RUN_RETENTION);
    expect(await t.mutation(pruneRuns, {})).toBe(0);
    setSystemTime(T0 + RUN_RETENTION + 1);
    expect(await t.mutation(pruneRuns, {})).toBe(1000);
    const ctx = { db: t.database.db, config: testConfig(), signal: new AbortController().signal };
    expect(await jobHandlers["bogorRun.pruneRuns"]!(ctx, {})).toBe(205);
    expect(await runs()).toHaveLength(0);
  });
});

it("counts concurrent retries once and publishes only committed changes", async () => {
  const player = await account(t, "player@example.com");
  const ticket = await tokenFor(11), played = play(11);
  const notices: string[] = [];
  const listener = await t.database.db.$client.listen("live", (payload) => { notices.push(payload); });
  try {
    await expect(t.run(async (db) => { await notifyBoard(db); throw new Error("rollback"); })).rejects.toThrow("rollback");
    const saves = await Promise.all([submit(player, ticket, played), submit(player, ticket, played)]);
    expect(saves[0]).toMatchObject({ ok: true });
    expect(saves[1]).toEqual(saves[0]);
    expect(await runs()).toHaveLength(1);
    const stats = await t.run((db) => db.select().from(gameStats));
    expect(stats).toMatchObject([{ players: 1, runs: 1 }, { players: 1, runs: 1 }]);
    for (let i = 0; !notices.length && i < 100; i++) await Bun.sleep(10);
    expect(notices.map((body) => JSON.parse(body))).toEqual([{ topic: "board:run", queries: ["bogorRun.leaderboard", "bogorRun.board"] }]);
  } finally {
    await listener.unlisten();
  }
});
