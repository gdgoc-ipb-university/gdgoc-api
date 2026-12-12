import { changesOverlapMs } from "../packages/shared/src/lib/bot-api";
import { differences } from "./migration/diff";
import { type Pair, reads } from "./migration/reads";

type Send = (request: Request) => Promise<Response>;
type Result = { ok: true; value: unknown } | { ok: false; failure: string };

async function send(input: Pair["api"], query: boolean, request: Send): Promise<Result> {
  const { url, body, headers } = input;
  try {
    const response = await request(new Request(url, {
      method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: body ? { ...headers, "content-type": "application/json" } : headers,
      body: body ? JSON.stringify(body) : undefined,
    }));
    if (response.status !== 200) {
      await response.body?.cancel();
      return { ok: false, failure: `HTTP ${response.status}` };
    }
    let value: unknown;
    try { value = await response.json(); }
    catch { return { ok: false, failure: "invalid JSON" }; }
    if (!query) return { ok: true, value };
    if (value && typeof value === "object" && "status" in value && value.status === "success" && "value" in value) {
      return { ok: true, value: value.value };
    }
    return { ok: false, failure: "query failed" };
  } catch {
    // A transport error can include a URL, a Discord ID or request credentials.
    return { ok: false, failure: "request failed" };
  }
}

function clockMatches(pair: Pair, body: unknown, start: number, end: number) {
  if (!body || typeof body !== "object" || !("serverTime" in body) || typeof body.serverTime !== "number") return false;
  if (body.serverTime < start - 5_000 || body.serverTime > end + 5_000) return false;
  return pair.name !== "bot/changes" || ("next" in body && body.next === body.serverTime - changesOverlapMs);
}

/** Run one pair at a time, so the bot's read budget is shared at a predictable rate. */
export async function compare(plan: Pair[], request: Send = fetch, log: (line: string) => void = console.log) {
  let failures = 0, different = 0, clocks = 0;
  if (!plan.length) throw new Error("No reads configured");
  for (const pair of plan) {
    const start = Date.now();
    const [left, right] = await Promise.all([send(pair.convex, Boolean(pair.query), request), send(pair.api, false, request)]);
    const end = Date.now();
    if (!left.ok || !right.ok) {
      log(`${pair.name} Convex=${left.ok ? "ok" : left.failure} API=${right.ok ? "ok" : right.failure}`);
      failures++;
      continue;
    }
    if (pair.signedIn && (!left.value || !right.value)) {
      log(`${pair.name} expected a signed-in viewer`);
      failures++;
    }
    const validClock = pair.clock && clockMatches(pair, left.value, start, end) && clockMatches(pair, right.value, start, end);
    if (pair.clock && !validClock) {
      log(`${pair.name} invalid clock or changes cursor`);
      failures++;
    }
    const before = different + clocks;
    for (const { pointer, kind } of differences(left.value, right.value)) {
      const expected = validClock && pair.clock?.includes(pointer);
      if (expected) clocks++;
      else different++;
      log(`${pair.name} ${JSON.stringify(pointer)} ${kind}${expected ? " (clock)" : ""}`);
    }
    if (before === different + clocks && (!pair.clock || validClock) && (!pair.signedIn || (left.value && right.value))) log(pair.name + " matched");
  }
  log(`${plan.length} pairs, ${failures} failed checks, ${different} differences, ${clocks} clock differences`);
  return failures === 0 && different === 0;
}

if (import.meta.main) {
  const plan = reads(process.env);
  try { if (!await compare(plan)) process.exitCode = 1; }
  catch { console.error("Comparison aborted"); process.exitCode = 1; }
}
