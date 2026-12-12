/**
 * Every call the site makes to Discord's REST API: the server join (#242) and the role sync (#243), so tests mock one
 * module. Nothing throws: a call returns `ok` with the data, or the HTTP status (0 when the network failed) with
 * Discord's error code and, for a 429, how long Discord asked us to wait.
 */

const apiBase = "https://discord.com/api/v10";
/** Discord asks bots to name themselves in this form. */
const userAgent = "DiscordBot (https://github.com/gdgoc-ipb-university/gdgoc-api, 1)";
const snowflake = /^\d{1,20}$/;

export type DiscordFailure = { ok: false; status: number; code?: number; message: string; retryAfterMs?: number };
export type DiscordResult<T> = { ok: true; status: number; data: T } | DiscordFailure;
export type DiscordUser = { id: string; username: string };

/** Rate limits, Discord's own outages and network failures pass; anything else needs a person. */
export function isRetryable(failure: DiscordFailure) {
  return failure.status === 0 || failure.status === 429 || failure.status >= 500;
}

/** Waits before each automatic retry after a 5xx or a network failure; after the last, the work is marked failed. */
export const retryDelays = [5_000, 30_000, 120_000, 600_000, 1_800_000];

/**
 * How long to wait before trying again after a failure on try `attempt` (0 for the first): as long as a 429 asks, or the
 * next of `retryDelays`. Null when the failure needs a person or the retries ran out.
 */
export function retryAfter(failure: DiscordFailure, attempt: number) {
  if (!isRetryable(failure) || attempt >= retryDelays.length) return null;
  return failure.status === 429 ? Math.max(failure.retryAfterMs ?? 0, 1_000) : retryDelays[attempt];
}

/** Shown in the server's audit log beside each role change the site makes. */
const roleReason = "Sinkronisasi peran dari website GDGoC IPB";

async function call<T>(path: string, auth: string, init: { method: "GET" | "PUT" | "DELETE"; body?: unknown; reason?: string }): Promise<DiscordResult<T>> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(`${apiBase}${path}`, {
      method: init.method, signal: AbortSignal.timeout(15_000),
      headers: {
        authorization: auth, "user-agent": userAgent,
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...(init.reason ? { "x-audit-log-reason": encodeURIComponent(init.reason) } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    // A connection cut while the body arrives is a network failure too.
    text = await response.text();
  } catch (cause) {
    return { ok: false, status: 0, message: cause instanceof Error ? cause.message : "Network error" };
  }
  let json: Record<string, unknown> | null = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  if (response.ok) return { ok: true, status: response.status, data: json as T };
  // A 429's body says how long to wait in seconds; the header is the fallback.
  const seconds = Number(json?.retry_after ?? response.headers.get("retry-after"));
  return {
    ok: false, status: response.status, message: typeof json?.message === "string" ? json.message : response.statusText,
    ...(typeof json?.code === "number" ? { code: json.code } : {}),
    ...(response.status === 429 && Number.isFinite(seconds) ? { retryAfterMs: Math.ceil(seconds * 1000) } : {}),
  };
}

/** The Discord account behind a member's OAuth token (`identify`). */
export async function currentUser(accessToken: string): Promise<DiscordResult<DiscordUser>> {
  const result = await call<{ id?: unknown; username?: unknown }>("/users/@me", `Bearer ${accessToken}`, { method: "GET" });
  if (!result.ok) return result;
  const { id, username } = result.data ?? {};
  if (typeof id !== "string" || typeof username !== "string") return { ok: false, status: result.status, message: "Discord returned no user" };
  return { ok: true, status: result.status, data: { id, username } };
}

/**
 * Discord's Add Guild Member: puts the user in the server with their own token (`guilds.join`) and the bot's. 201 means
 * added and 204 already a member; both are success. The bot must be in the server with Create Invite permission.
 */
export async function addGuildMember({ guildId, userId, accessToken, botToken }: { guildId: string; userId: string; accessToken: string; botToken: string }): Promise<DiscordResult<null>> {
  if (!snowflake.test(guildId) || !snowflake.test(userId)) return { ok: false, status: 400, message: "Invalid Discord ID" };
  const result = await call<unknown>(`/guilds/${guildId}/members/${userId}`, `Bot ${botToken}`, { method: "PUT", body: { access_token: accessToken } });
  return result.ok ? { ok: true, status: result.status, data: null } : result;
}

/** The roles of a member of the server, by ID (`GET /guilds/{guild}/members/{user}`). Not in the server is a 404, code 10007. */
export async function memberRoles({ guildId, userId, botToken }: { guildId: string; userId: string; botToken: string }): Promise<DiscordResult<string[]>> {
  if (!snowflake.test(guildId) || !snowflake.test(userId)) return { ok: false, status: 400, message: "Invalid Discord ID" };
  const result = await call<{ roles?: unknown }>(`/guilds/${guildId}/members/${userId}`, `Bot ${botToken}`, { method: "GET" });
  if (!result.ok) return result;
  const roles = result.data?.roles;
  if (!Array.isArray(roles) || !roles.every((role) => typeof role === "string")) return { ok: false, status: result.status, message: "Discord returned no roles" };
  return { ok: true, status: result.status, data: roles };
}

/**
 * Gives a member one role or takes it away (`PUT` or `DELETE /guilds/{guild}/members/{user}/roles/{role}`), with the
 * reason in the server's audit log. Discord answers 204 either way, also when nothing changed. The bot needs Manage Roles
 * and its own role above this one.
 */
export async function setMemberRole({ guildId, userId, roleId, botToken, give }: { guildId: string; userId: string; roleId: string; botToken: string; give: boolean }): Promise<DiscordResult<null>> {
  if (![guildId, userId, roleId].every((id) => snowflake.test(id))) return { ok: false, status: 400, message: "Invalid Discord ID" };
  const result = await call<unknown>(`/guilds/${guildId}/members/${userId}/roles/${roleId}`, `Bot ${botToken}`, { method: give ? "PUT" : "DELETE", reason: roleReason });
  return result.ok ? { ok: true, status: result.status, data: null } : result;
}
