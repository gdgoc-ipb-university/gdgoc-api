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
