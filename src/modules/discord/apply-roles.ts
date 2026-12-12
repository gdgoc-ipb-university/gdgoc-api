import type { Static } from "@sinclair/typebox";
import { t } from "elysia";
import {
  discordRoleKeys, discordRoleLabels, managedRoleKeys, roleChanges, type DiscordRoleKey, type DiscordRoleMap,
} from "../../../packages/shared/src/lib/discord-roles";
import type { Config } from "../../config";
import { isRetryable, memberRoles, retryAfter, setMemberRole, type DiscordFailure } from "./api";

type RoleSettings = { guildId: string; botToken: string; map: DiscordRoleMap };
export function roleSettings({ discord, discordRoles: { map } }: Config): RoleSettings | null {
  return discord && map ? { guildId: discord.guildId, botToken: discord.botToken, map } : null;
}

export const notInServer = "Akun Discord ini tidak ada di server, jadi perannya tidak bisa diatur.";

/** A short reason for staff, in Indonesian, naming the role when one call failed. */
export function roleFailure(failure: DiscordFailure, key?: DiscordRoleKey) {
  const role = key ? ` ${discordRoleLabels[key]}` : "";
  if (isRetryable(failure)) return "Discord sedang bermasalah. Peran dicoba lagi pada sinkronisasi berikutnya.";
  if (failure.code === 10007) return notInServer;
  if (failure.code === 10011) return `Peran${role} tidak ada di server Discord. Periksa DISCORD_ROLE_IDS.`;
  if (failure.code === 10004) return "Server Discord tidak ditemukan. Periksa DISCORD_GUILD_ID.";
  if (failure.status === 401) return "Token bot Discord tidak berlaku. Periksa DISCORD_BOT_TOKEN.";
  if (failure.status === 403) return `Bot belum boleh mengatur peran${role}. Beri bot izin Manage Roles, dan letakkan perannya di atas peran yang dikelola website.`;
  return `Discord menolak permintaan (${failure.status}${failure.code ? `, kode ${failure.code}` : ""}).`;
}

const busy = "Discord sedang sibuk. Sinkronisasi dicoba lagi otomatis.";
export const outcome = t.Union([
  t.Object({ kind: t.Literal("synced"), roles: t.Array(t.String()) }),
  t.Object({ kind: t.Literal("retry"), delayMs: t.Number(), error: t.String(), roles: t.Optional(t.Array(t.String())) }),
  t.Object({ kind: t.Literal("failed"), error: t.String(), roles: t.Optional(t.Array(t.String())) }),
  // DISCORD_ROLE_IDS was taken away or broken since the run was asked for.
  t.Object({ kind: t.Literal("off") }),
]);
export type Outcome = Static<typeof outcome>;

/**
 * Reads a member's roles and gives or takes away the managed ones that differ from `wanted`, removals first, one call
 * each, so a role outside the map is never touched. A failure Discord may get over (a 429, its own errors, the network)
 * stops the run to try again later; any other is kept and the rest still run. `roles` is what the member then holds.
 */
export async function applyRoles(settings: RoleSettings, userId: string, wanted: DiscordRoleKey[], attempt: number): Promise<Exclude<Outcome, { kind: "off" }>> {
  const { guildId, botToken, map } = settings;
  const current = await memberRoles({ guildId, userId, botToken });
  if (!current.ok) {
    const delayMs = retryAfter(current, attempt);
    return delayMs === null ? { kind: "failed", error: roleFailure(current) } : { kind: "retry", delayMs, error: busy };
  }
  const held = new Set(managedRoleKeys(map, current.data));
  const roles = () => discordRoleKeys.filter((key) => held.has(key));
  const { add, remove } = roleChanges(map, wanted, current.data);
  let error: string | null = null;
  for (const [key, give] of [...remove.map((key) => [key, false] as const), ...add.map((key) => [key, true] as const)]) {
    const result = await setMemberRole({ guildId, userId, roleId: map[key]!, botToken, give });
    if (result.ok) { if (give) held.add(key); else held.delete(key); continue; }
    if (isRetryable(result)) {
      // Discord is limiting us or failing: no more calls this run, whether it tries again later or has run out of tries.
      const delayMs = retryAfter(result, attempt);
      return delayMs === null ? { kind: "failed", error: roleFailure(result), roles: roles() } : { kind: "retry", delayMs, error: busy, roles: roles() };
    }
    error ??= roleFailure(result, key);
  }
  return error ? { kind: "failed", error, roles: roles() } : { kind: "synced", roles: roles() };
}
