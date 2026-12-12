import { afterAll, expect, it } from "bun:test";
import { changesOverlapMs } from "../packages/shared/src/lib/bot-api";
import { compare } from "./compare";
import { differences } from "./migration/diff";
import { doc, file, fixtures } from "./migration/fixture";
import { reads } from "./migration/reads";

const env = {
  COMPARE_CONVEX_SITE: "https://site.example", COMPARE_CONVEX_URL: "https://convex.example",
  COMPARE_API_URL: "http://localhost:3100", COMPARE_DISCORD_ID: "111111111111111111",
  COMPARE_CONVEX_TOKEN: "fixture-jwt", COMPARE_API_COOKIE: "session=fixture",
  BOT_READ_KEY: "read-key", BOT_SYNC_KEY: "sync-fixture".repeat(3), COMPARE_ACTOR: "staff",
};

it("reports every differing path, preserving array order and distinguishing missing, null and type", () => {
  const before = { "a/b~": [1, 2, null], empty: null, age: 1, same: { x: 1, y: 2 } };
  const after = { "a/b~": [2, 1], extra: true, age: "1", same: { y: 2, x: 1 } };
  expect([...differences(before, after)]).toEqual([
    { pointer: "/a~1b~0/0", kind: "value" }, { pointer: "/a~1b~0/1", kind: "value" },
    { pointer: "/a~1b~0/2", kind: "missing on API" }, { pointer: "/empty", kind: "missing on API" },
    { pointer: "/age", kind: "type" }, { pointer: "/extra", kind: "extra on API" },
  ]);
});

it("compares the same inputs, confines keys to their callers and unwraps only Convex queries", async () => {
  const plan = reads(env);
  const seen: Request[] = [], lines: string[] = [];
  const start = Date.now();
  const ok = await compare(plan, async (request) => {
    seen.push(request);
    const url = new URL(request.url);
    if (url.pathname.startsWith("/bot/")) {
      const serverTime = start + (url.hostname === "localhost" ? 1 : 0);
      return Response.json({ serverTime, next: url.pathname === "/bot/v1/changes" ? serverTime - changesOverlapMs : undefined });
    }
    const value = url.pathname === "/members/profile" || (url.pathname === "/api/query" &&
      (await request.clone().json() as { path: string }).path === "members:profile") ? null : { id: "example" };
    return Response.json(url.hostname === "convex.example" ? { status: "success", value } : value);
  }, (line) => lines.push(line));
  expect(ok).toBe(true);
  expect(seen).toHaveLength(2 * plan.length);
  expect(lines.some((line) => line.includes('"/next" value (clock)'))).toBe(true);
  for (let i = 0; i < seen.length; i += 2) {
    const left = seen[i], right = seen[i + 1];
    expect(left.redirect).toBe("error");
    expect(right.redirect).toBe("error");
    if (left.url.startsWith(env.COMPARE_CONVEX_SITE)) {
      expect(new URL(left.url).pathname).toBe(new URL(right.url).pathname);
      for (const req of [left, right]) {
        expect(req.headers.has("cookie")).toBe(false);
        expect(req.headers.get("authorization")).toBe("Bearer " + (req.url.includes("/gogo/") ? env.BOT_SYNC_KEY : env.BOT_READ_KEY));
        expect(req.method).toBe(req.url.endsWith("/memory/search") ? "POST" : "GET");
      }
      expect(await left.text()).toBe(await right.text());
    } else {
      expect(left.url).toBe(env.COMPARE_CONVEX_URL + "/api/query");
      expect(left.headers.get("authorization")).toBe("Bearer fixture-jwt");
      expect(right.headers.get("cookie")).toBe("session=fixture");
      expect(right.headers.has("authorization")).toBe(false);
      expect(await left.json()).toEqual({ path: plan[i / 2].name, args: await right.json(), format: "json" });
    }
  }
});

it("fails even when both endpoints fail identically, continues and omits private values", async () => {
  const plan = reads(env), lines: string[] = [];
  const ok = await compare(plan, async (request) => {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/programs")) return new Response("private", { status: 401 });
    if (url.pathname.endsWith("/cohorts")) throw new Error("private");
    if (url.pathname.endsWith("/events")) return new Response("private");
    if (url.pathname.endsWith("/tasks")) return Response.json({ serverTime: Date.now(), tasks: [url.hostname + "-private"] });
    if (url.pathname === "/api/query") return Response.json({ status: "error", errorMessage: "private" });
    return Response.json({ serverTime: Date.now() });
  }, (line) => lines.push(line));
  expect(ok).toBe(false);
  const output = lines.join("\n");
  for (const expected of ["HTTP 401", "request failed", "invalid JSON", "query failed", '"/tasks/0" value', "invalid clock or changes cursor"]) expect(output).toContain(expected);
  for (const secret of ["private", env.BOT_READ_KEY, env.BOT_SYNC_KEY, env.COMPARE_DISCORD_ID, env.COMPARE_API_COOKIE]) expect(output).not.toContain(secret);
});

it("rejects invalid settings before any request and runs the guest reads without credentials", () => {
  for (const change of [
    { COMPARE_CONVEX_SITE: env.COMPARE_API_URL }, { BOT_SYNC_KEY: "short" }, { COMPARE_API_URL: "http://example.org" },
    { COMPARE_ACTOR: "" }, { COMPARE_API_COOKIE: "" }, { COMPARE_DISCORD_ID: "123" },
  ]) expect(() => reads({ ...env, ...change })).toThrow();
  for (const pair of reads({ ...env, COMPARE_ACTOR: "guest" }).filter((item) => item.query)) {
    expect(pair.convex.headers).toEqual({});
    expect(pair.api.headers).toEqual({});
  }
});

it("never treats two expired sessions or a missing server clock as a match", async () => {
  const plan = reads(env).filter(({ name }) => name === "auth:viewer" || name === "bot/tasks");
  const output: string[] = [];
  const result = await compare(plan, async (request) => Response.json(
    request.url.endsWith("/api/query") ? { status: "success", value: null } : request.url.endsWith("/tasks") ? { tasks: [] } : null,
  ), (line) => output.push(line));
  expect(result).toBe(false);
  expect(output).toContain("auth:viewer expected a signed-in viewer");
  expect(output).toContain("bot/tasks invalid clock or changes cursor");
});

it("compares the complete profile projection, including the original ID, fraction, optional fields and photo owner", async () => {
  const plan = reads(env).filter(({ name }) => name === "members:profile");
  const common = { ownerId: "owner", fullName: "Example", campus: "Campus", studyProgram: "Test", nextStep: 6, revision: 6, updatedAt: 4 };
  const source = { ...common, _id: "profile", _creationTime: 2.25, photoStorageId: "upload" };
  const target = {
    ...common, id: "profile", creationTime: 2.25, photoStorageId: "photos/owner/upload", photoUploadedAt: null,
    institutionKind: null, instagram: null, instagramChangedAt: null, completedAt: null, memberType: null, division: null,
    deactivatedAt: null, accessUpdatedBy: null, tagConfirmedAt: null, tagConfirmedBy: null, joinedVia: null,
  };
  const run = (api: object) => compare(plan, async (req) => Response.json(
    req.url.endsWith("/api/query") ? { status: "success", value: source } : api,
  ), () => {});
  expect(await run(target)).toBe(true);
  for (const change of [{ id: "other" }, { creationTime: 2 }, { instagram: undefined }, { instagram: "other" },
    { photoStorageId: "photos/other/upload" }, { extra: null }]) expect(await run({ ...target, ...change })).toBe(false);
});

let drop: (() => Promise<void>) | undefined;
afterAll(async () => { await drop?.(); });

it("verifies only trusted uploaded photos by type and bytes without forwarding credentials or exposing signed URLs", async () => {
  const bucket = "https://storage.example/photos";
  const plan = reads({ ...env, COMPARE_PHOTO_BUCKET_URL: bucket }).filter(({ name }) => name === "dashboard:members");
  const source = env.COMPARE_CONVEX_URL + "/api/storage/object";
  const target = bucket + "/photos/owner/id?X-Amz-Signature=private";
  const fixture = await fixtures();
  drop = fixture.drop;
  const snapshot = await fixture.archive({
    memberProfiles: [doc("profile", { ownerId: "owner", photoStorageId: "id" })],
    _storage: [file("id", "image")],
  }, { "_storage/id.png": "image" });
  const downloads: Request[] = [], lines: string[] = [];
  async function run(from: string, to: string, bytes = "image", type = "image/png", status = 200) {
    return compare(plan, async (req) => {
      if (req.method === "GET") {
        downloads.push(req);
        const api = req.url === to;
        return new Response(api ? bytes : "image", { status: api ? status : 200, headers: { "content-type": api ? type : "image/png" } });
      }
      const convex = req.url.endsWith("/api/query");
      const value = { rows: [{ ownerId: "owner", photoUploaded: true, photo: convex ? from : to }] };
      return Response.json(convex ? { status: "success", value } : value);
    }, (line) => lines.push(line), snapshot);
  }
  expect(await run(source, target)).toBe(true);
  expect(downloads.map(({ url }) => url)).toEqual([source, target]);
  for (const request of downloads) {
    expect(request.redirect).toBe("error");
    expect(request.headers.has("cookie") || request.headers.has("authorization")).toBe(false);
  }
  expect(await run(source, target, "other")).toBe(false);
  expect(await run(source, target, "image", "image/jpeg")).toBe(false);
  expect(await run(source, target, "image", "image/png", 403)).toBe(false);
  expect(await run(source, target, "oversize")).toBe(false);
  downloads.length = 0;
  expect(await run(source.replace("convex.", "untrusted."), target)).toBe(false);
  expect(await run(source, target.replace("owner", "other"))).toBe(false);
  expect(await run(source, target.replace("/id?", "/different?"))).toBe(false);
  expect(await run(source, target.replace("storage.", "untrusted."))).toBe(false);
  expect(downloads).toHaveLength(0);
  expect(lines.join(" ")).not.toContain("private");
});
