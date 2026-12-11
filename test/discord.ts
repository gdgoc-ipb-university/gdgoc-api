import { expect, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { discordRoleKeys, type DiscordRoleKey } from "../packages/shared/src/lib/discord-roles";
import { authAccount } from "../src/db/schema/auth";
import { discordLinks } from "../src/db/schema/discord";
import { jobHandlers } from "../src/jobs/handlers";
import type { JobName } from "../src/jobs/queues";
import { runJob } from "../src/jobs/worker";
import type { ApiTest } from "./api";

export const ids = Object.fromEntries(discordRoleKeys.map((key, i) => [key, String(900000000000000001n + BigInt(i))])) as Record<DiscordRoleKey, string>;
export const settings = {
  DISCORD_CLIENT_ID: "client", DISCORD_CLIENT_SECRET: "secret", DISCORD_BOT_TOKEN: "bot-token", DISCORD_GUILD_ID: "900000000000000000",
  DISCORD_ROLE_IDS: discordRoleKeys.map((key) => `${key}=${ids[key]}`).join(","), APPRECIATION_ADMIN_EMAILS: "owner@example.com",
};

export async function joined(t: ApiTest, ownerId: string, discordId = "111", joinStatus: "joined" | "pending" | "failed" = "joined") {
  const at = new Date();
  await t.run(async (db) => {
    await db.insert(authAccount).values({ id: `da-${ownerId}`, userId: ownerId, accountId: discordId, providerId: "discord", createdAt: at, updatedAt: at });
    await db.insert(discordLinks).values({ ownerId, discordId, linkedAt: Date.now(), attempts: 1, joinStatus, username: ownerId });
  });
}

export const link = async (t: ApiTest, ownerId: string) => (await t.deps.db.select().from(discordLinks).where(eq(discordLinks.ownerId, ownerId)))[0]!;

/** Take a queued job as a worker does. Tests check the scheduled times separately. */
export async function work(t: ApiTest, name: JobName = "discordRoles.sync") {
  const boss = t.deps.boss!;
  const [job] = await boss.fetch<Record<string, unknown>>(name, { includeMetadata: true, ignoreStartAfter: true });
  expect(job).toBeDefined();
  await runJob({ deps: t.deps, alert: async () => {} }, name, jobHandlers[name]!, job!, false);
  await boss.complete(name, job!.id);
  return job!;
}

export function discord() {
  const held = new Map<string, Set<string>>();
  const roles = (userId = "111") => {
    if (!held.has(userId)) held.set(userId, new Set());
    return held.get(userId)!;
  };
  const calls: string[] = [];
  const beforeGive: (() => Promise<void>)[] = [];
  const responses: (Response | null)[] = [];
  spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, { method }: RequestInit = {}) => {
    const [userId, , roleId] = String(input).split("/members/")[1]!.split("/");
    calls.push(`${method} ${roleId ?? userId}`);
    const override = responses.shift();
    if (override) return override;
    if (method === "GET") return Response.json({ roles: [...roles(userId)] });
    if (method === "PUT") { await beforeGive.shift()?.(); roles(userId).add(roleId!); }
    else roles(userId).delete(roleId!);
    return new Response(null, { status: 204 });
  }) as typeof fetch);
  return { calls, roles, responses, beforeGive };
}
