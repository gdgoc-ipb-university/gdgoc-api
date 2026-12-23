import { eq, gt, isNull } from "drizzle-orm";
import { Elysia, t } from "elysia";
import { botRateLimit, parseSince, requestsAvailable } from "../../../packages/shared/src/lib/bot-api";
import { gogoChannels, gogoFacts, gogoRequests, gogoTeachers } from "../../db/schema/gogo";
import { type FunctionDeps, mutation, query, runMutation, runQuery } from "../../functions";
import { parseActivityPush, parseChannelPush, parseImport, parseFactPush, parseTeacherPush, type Parsed } from "../../../packages/shared/src/lib/gogo-sync";
import { parseDmPush, sync as syncDms } from "./dms";
import * as gogoPush from "./push";
import { rateLimited, reply, serveKey } from "../bot/access";
import { factView, gogoState, liveFacts, patchState, type FactView } from "./store";

const prefix = "/bot/v1/gogo/";
const pageSize = 500;

const admit = mutation({
  internal: true,
  args: t.Object({}),
  handler: async (ctx) => {
    const now = Date.now();
    const [bucket] = await ctx.db.select().from(gogoRequests).orderBy(gogoRequests.creationTime, gogoRequests.id).limit(1);
    const available = requestsAvailable(bucket ?? null, now);
    if (available < 1) return { retryAfterMs: Math.ceil((1 - available) * botRateLimit.refillMs), storeId: null };
    const use = { tokens: available - 1, tokensAt: now };
    if (bucket) await ctx.db.update(gogoRequests).set(use).where(eq(gogoRequests.id, bucket.id));
    else await ctx.db.insert(gogoRequests).values(use);
    const state = await gogoState(ctx);
    const storeId = state.storeId ?? crypto.randomUUID();
    if (!state.storeId) await patchState(ctx, { storeId });
    return { retryAfterMs: null, storeId };
  },
});

const seen = mutation({
  internal: true,
  args: t.Object({}),
  handler: async ({ db }) => {
    const [bucket] = await db.select().from(gogoRequests).orderBy(gogoRequests.creationTime, gogoRequests.id).limit(1);
    if (bucket) await db.update(gogoRequests).set({ lastSeenAt: Date.now() }).where(eq(gogoRequests.id, bucket.id));
    return null;
  },
});

const teacherView = (row: typeof gogoTeachers.$inferSelect) => ({ discordId: row.discordId, name: row.name ?? null, allowedAt: row.allowedAt, version: row.version });
const channelView = (row: typeof gogoChannels.$inferSelect) => ({
  id: row.channelId, reads: row.reads, chimes: row.chimes, liveliness: row.liveliness, paused: row.paused, pausedUntil: row.pausedUntil ?? null, version: row.version,
});

export type Changes = {
  since: number; version: number; more: boolean; reset: boolean;
  facts: FactView[]; deletedFacts: { id: string; ref: string | null; version: number }[];
  teachers: ReturnType<typeof teacherView>[]; removedTeachers: { discordId: string; version: number }[];
  channels: ReturnType<typeof channelView>[]; channelsConfigured: boolean;
};

/**
 * What changed after version `since`, at most `pageSize` changes in version order. A `since` below the floor (a tombstone
 * newer than it was purged), or ahead of the counter (a restored backup, another deployment), gets the whole live set
 * instead, so the bot starts over rather than missing changes.
 */
export const changes = query({
  internal: true,
  args: t.Object({ since: t.Number() }),
  handler: async (ctx, { since }): Promise<Changes> => {
    const state = await gogoState(ctx);
    if (since < state.floor || since > state.version) {
      return {
        since, version: state.version, more: false, reset: true,
        facts: (await liveFacts(ctx)).map(factView), deletedFacts: [],
        teachers: (await ctx.db.select().from(gogoTeachers).where(isNull(gogoTeachers.removedAt)).orderBy(gogoTeachers.creationTime, gogoTeachers.id)).map(teacherView), removedTeachers: [],
        channels: (await ctx.db.select().from(gogoChannels).orderBy(gogoChannels.creationTime, gogoChannels.id)).map(channelView), channelsConfigured: state.channelsConfigured,
      };
    }
    const [facts, teachers, channels] = await Promise.all([
      ctx.db.select().from(gogoFacts).where(gt(gogoFacts.version, since)).orderBy(gogoFacts.version).limit(pageSize + 1),
      ctx.db.select().from(gogoTeachers).where(gt(gogoTeachers.version, since)).orderBy(gogoTeachers.version).limit(pageSize + 1),
      ctx.db.select().from(gogoChannels).where(gt(gogoChannels.version, since)).orderBy(gogoChannels.version).limit(pageSize + 1),
    ]);
    // Versions are unique across the three tables. Each fetched its lowest pageSize + 1, so every row up to the page's
    // last version is among them.
    const versions = [...facts, ...teachers, ...channels].map((row) => row.version).sort((a, b) => a - b);
    const more = versions.length > pageSize;
    const version = more ? versions[pageSize - 1] : state.version;
    const within = <R extends { version: number }>(rows: R[]) => rows.filter((row) => row.version <= version);
    return {
      since, version, more, reset: false,
      facts: within(facts).filter((row) => row.deletedAt === null).map(factView),
      deletedFacts: within(facts).filter((row) => row.deletedAt !== null).map((row) => ({ id: row.id, ref: row.ref ?? null, version: row.version })),
      teachers: within(teachers).filter((row) => row.removedAt === null).map(teacherView),
      removedTeachers: within(teachers).filter((row) => row.removedAt !== null).map((row) => ({ discordId: row.discordId, version: row.version })),
      channels: within(channels).map(channelView), channelsConfigured: state.channelsConfigured,
    };
  },
});

type Answer = { status: number; body: object };
const bad = (message: string): Answer => ({ status: 400, body: { error: "bad_request", message } });

const maxBody = 256 * 1024;
type Push = (ctx: FunctionDeps, body: unknown) => Promise<Answer>;
/** A push that parses its body into a whole request or a 400, and answers with what the mutation returns. */
function push<T>(parse: (body: unknown) => Parsed<T>, apply: (ctx: FunctionDeps, value: T) => Promise<object>): Push {
  return async (ctx, body) => {
    const parsed = parse(body);
    if (!parsed.ok) return { status: 400, body: { error: "bad_request", message: parsed.message } };
    return { status: 200, body: await apply(ctx, parsed.value) };
  };
}

/** The push endpoints, by path. */
const pushes: Record<string, Push> = {
  facts: push(parseFactPush, (ctx, changes) => runMutation(ctx, null, gogoPush.facts, { changes })),
  teachers: push(parseTeacherPush, (ctx, changes) => runMutation(ctx, null, gogoPush.teachers, { changes })),
  channels: push(parseChannelPush, (ctx, channels) => runMutation(ctx, null, gogoPush.channels, { channels })),
  activity: push((body) => parseActivityPush(body, Date.now()), (ctx, { days, skipped }) => runMutation(ctx, null, gogoPush.activity, { days, skipped })),
  dms: push(parseDmPush, (ctx, value) => runMutation(ctx, null, syncDms, { push: value })),
  import: async (ctx, body) => {
    const parsed = parseImport(body);
    if (!parsed.ok) return bad(parsed.message);
    const result = await runMutation(ctx, null, gogoPush.importAll, { body: parsed.value });
    if (!result.imported) return { status: 409, body: { error: "already_imported", facts: result.facts } };
    return { status: 200, body: { facts: result.facts, teachers: result.teachers } };
  },
};

async function route(deps: FunctionDeps, request: Request): Promise<Answer> {
  const url = new URL(request.url), path = url.pathname.slice(prefix.length);
  if (request.method === "GET" && path === "changes") {
    const since = parseSince(url.searchParams.get("since"));
    if (since === null) return bad("since must be a version, a whole number from 0");
    return { status: 200, body: await runQuery(deps, null, changes, { since }) };
  }
  const push = request.method === "POST" && Object.hasOwn(pushes, path) ? pushes[path] : undefined;
  if (!push) return { status: 404, body: { error: "not_found" } };
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > maxBody) return { status: 413, body: { error: "too_large" } };
  let body: unknown;
  const text = new TextDecoder().decode(bytes);
  let invalidName = false;
  try {
    // Names and categories go directly into Postgres. Fact content has per-change refusals instead.
    body = JSON.parse(text, text.includes("\\u0000") ? (key, value) => {
      if ((key === "name" || key === "category") && typeof value === "string" && value.includes("\0")) invalidName = true;
      return value;
    } : undefined);
  } catch { return bad("the body must be JSON"); }
  if (invalidName) return bad("names and categories cannot contain NUL");
  return push(deps, body);
}

// Authenticate and charge the sync bucket before revealing paths or parsing a push. A failed push
// must not update the staff dashboard's last successful sync time.
export function syncRoutes(deps: FunctionDeps) {
  const sync = serveKey(() => {
    const { botSyncKey: key, botReadKey } = deps.config;
    return key && key.length >= 32 && key !== botReadKey ? key : undefined;
  }, async (request) => {
    const admitted = await runMutation(deps, null, admit, {});
    if (admitted.retryAfterMs !== null) return rateLimited(admitted.retryAfterMs);
    const { status, body } = await route(deps, request);
    if (status !== 200) return reply(status, body);
    await runMutation(deps, null, seen, {});
    return reply(status, { ...body, storeId: admitted.storeId, serverTime: Date.now() });
  });
  return new Elysia()
    .get("/bot/v1/gogo/*", sync, { detail: { tags: ["Bot"], summary: "Pull Gogo changes" } })
    .post("/bot/v1/gogo/*", sync, { parse: "none", detail: { tags: ["Bot"], summary: "Push Gogo changes" } });
}
