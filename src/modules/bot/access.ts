import { eq } from "drizzle-orm";
import { t } from "elysia";
import { bearerKey, botRateLimit, eventContent, keyMatches, programEvents, requestsAvailable } from "../../../packages/shared/src/lib/bot-api";
import { botEventVersions, botRequests } from "../../db/schema/discord";
import { type FunctionDeps, mutation, runMutation } from "../../functions";

export function reply(status: number, body: object, cache = "no-store", headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": cache, ...headers } });
}

// Each accepted read records changes to program events. First deployment starts with a silent baseline.
export const admit = mutation({
  internal: true,
  args: t.Object({}),
  handler: async ({ db }) => {
    const now = Date.now();
    const [bucket] = await db.select().from(botRequests).orderBy(botRequests.creationTime, botRequests.id).limit(1);
    const available = requestsAvailable(bucket ?? null, now);
    if (available < 1) return Math.ceil((1 - available) * botRateLimit.refillMs);
    const use = { tokens: available - 1, tokensAt: now };
    if (bucket) await db.update(botRequests).set(use).where(eq(botRequests.id, bucket.id));
    else await db.insert(botRequests).values(use);

    const events = await db.select().from(botEventVersions);
    const stored = new Map(events.map((row) => [row.eventId, row]));
    for (const event of programEvents()) {
      const content = eventContent(event), row = stored.get(event.id);
      if (!row) await db.insert(botEventVersions).values({ eventId: event.id, content, updatedAt: events.length ? now : 0 });
      else if (row.content !== content) await db.update(botEventVersions).set({ content, updatedAt: now }).where(eq(botEventVersions.id, row.id));
    }
    return null;
  },
});

async function checkKey(request: Request, expected?: string) {
  if (!expected) return reply(503, { error: "unavailable" });
  if (!(await keyMatches(bearerKey(request.headers.get("Authorization")), expected))) {
    return reply(401, { error: "unauthorized" }, "no-store", { "WWW-Authenticate": "Bearer" });
  }
  return null;
}

export function rateLimited(ms: number) {
  return reply(429, { error: "rate_limited" }, "no-store", { "Retry-After": String(Math.ceil(ms / 1000)) });
}

// Like serve(), only a handler registered here can be recognized by the route coverage test. Cookies and
// browser origins grant nothing on these service-to-service routes.
const handlers = new WeakSet<object>();
export const isBotHandler = (handler: unknown) => typeof handler === "function" && handlers.has(handler);
type Read = (request: Request) => Promise<Response>;
export function serveKey(key: () => string | undefined, read: Read) {
  const handler = async ({ request }: { request: Request }) => {
    const refused = await checkKey(request, key());
    return refused ?? read(request);
  };
  handlers.add(handler);
  return handler;
}

export function serveRead(deps: FunctionDeps, read: Read) {
  return serveKey(() => deps.config.botReadKey, async (request) => {
    const wait = await runMutation(deps, null, admit, {});
    if (wait !== null) return rateLimited(wait);
    return read(request);
  });
}
