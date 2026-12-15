import { leagueCategories } from "../../packages/shared/src/lib/league-categories";

type Env = Record<string, string | undefined>;
type Input = { url: string; headers: Record<string, string>; body?: object };
export type Pair = { name: string; convex: Input; api: Input; query?: boolean; clock?: string[]; signedIn?: boolean; photoBucket?: string };

function required(env: Env, name: string) {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function origin(env: Env, name: string, bucket = false) {
  const raw = required(env, name);
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (!url || url.username || url.password || url.search || url.hash ||
    (bucket ? !/^\/[a-zA-Z0-9_-]+(?:[.][a-zA-Z0-9_-]+)*\/?$/.test(url.pathname) : url.pathname !== "/") ||
    !(url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))) {
    throw new Error(`${name} must be an HTTPS origin or a local HTTP origin`);
  }
  return bucket ? url.origin + url.pathname.replace(/\/$/, "") : url.origin;
}

/** The plan is deliberately closed. Only explicitly trusted storage origins can serve photo comparisons. */
export function reads(env: Env): Pair[] {
  const site = origin(env, "COMPARE_CONVEX_SITE"), backend = origin(env, "COMPARE_CONVEX_URL"), target = origin(env, "COMPARE_API_URL");
  if (site === target || backend === target) throw new Error("Use distinct Convex and API origins");
  const readKey = required(env, "BOT_READ_KEY"), syncKey = required(env, "BOT_SYNC_KEY");
  if (syncKey.length < 32 || syncKey === readKey) throw new Error("BOT_SYNC_KEY must be distinct and at least 32 characters");
  const discordId = required(env, "COMPARE_DISCORD_ID");
  if (!/^\d{17,20}$/.test(discordId)) throw new Error("COMPARE_DISCORD_ID must be a Discord ID");
  const actor = required(env, "COMPARE_ACTOR");
  if (!["guest", "member", "staff"].includes(actor)) throw new Error("COMPARE_ACTOR must be guest, member or staff");

  const photoBucket = env.COMPARE_PHOTO_BUCKET_URL ? origin(env, "COMPARE_PHOTO_BUCKET_URL", true) : undefined;
  const pairs: Pair[] = [];
  function bot(name: string, path: string, body?: object) {
    const key = name === "gogo/changes" ? syncKey : readKey;
    const headers = { authorization: `Bearer ${key}` };
    const url = "/bot/v1/" + path;
    pairs.push({
      name: "bot/" + name, convex: { url: site + url, headers, body }, api: { url: target + url, headers, body },
      clock: name === "changes" ? ["/serverTime", "/next"] : ["/serverTime"],
    });
  }
  for (const path of ["programs", "events", "cohorts", "tasks", "member-oprec", "league"]) bot(path, path);
  for (const { slug } of leagueCategories) bot("league/" + slug, "league/categories/" + slug);
  for (const suffix of ["status", "member"]) bot("discord/" + suffix, `discord/${discordId}/${suffix}`);
  bot("changes", "changes?since=0");
  bot("gogo/changes", "gogo/changes?since=0");
  bot("memory/search", "memory/search", { query: env.COMPARE_SEARCH?.trim() || "imphnen", limit: 5 });

  const convexHeaders: Record<string, string> = {}, apiHeaders: Record<string, string> = {};
  if (actor !== "guest") {
    convexHeaders.authorization = "Bearer " + required(env, "COMPARE_CONVEX_TOKEN");
    apiHeaders.cookie = required(env, "COMPARE_API_COOKIE");
  }
  function query(name: string, args: object = {}) {
    pairs.push({
      name, query: true, photoBucket, signedIn: name === "auth:viewer" && actor !== "guest",
      convex: { url: backend + "/api/query", headers: convexHeaders, body: { path: name, args, format: "json" } },
      api: { url: target + "/" + name.replace(":", "/"), headers: apiHeaders, body: args },
    });
  }
  for (const name of ["auth:configuration", "auth:viewer", "memberOprec:status", "members:profile", "dashboard:viewer"]) query(name);
  if (actor !== "guest") query("cards:mine");
  if (actor === "staff") {
    query("dashboard:stats");
    query("dashboard:members", { search: "", filters: {}, page: 1, pageSize: 25 });
  }
  return pairs;
}
