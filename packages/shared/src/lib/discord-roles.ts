/**
 * The Discord roles the site keeps in step with what it knows about a linked account (#243, epic #241): Member and
 * Verified for every active, onboarded member, Core Team or BoD with their division's role for a tag staff confirmed,
 * Tech League with the category's role for anyone in a team this season (#630), member or not, and Flag Hunter for who
 * solved the Discord flag task (#967). Shared by the backend and the pages. Each deployment names the roles in
 * `DISCORD_ROLE_IDS`; the site never touches a role outside it.
 */
import type { DiscordEnv } from "./discord";
import type { LeagueTrack } from "./league-team";
import type { MemberType } from "./onboarding";

export const discordRoleEnvName = "DISCORD_ROLE_IDS";

/** The roles the site can manage, in the order staff see them, and the key each has in `DISCORD_ROLE_IDS`. */
const divisionKeys = ["program-development", "media-creative", "technical", "community-external", "secretary-treasurer"] as const;
export const discordRoleKeys = [
  "member", "core", "bod", ...divisionKeys, "verified", "league", "league-software", "league-uiux", "league-business",
  "flag-hunter",
] as const;
export type DiscordRoleKey = (typeof discordRoleKeys)[number];
export const discordRoleLabels: Record<DiscordRoleKey, string> = {
  member: "Member", core: "Core Team", bod: "BoD", "program-development": "Program & Development", "media-creative": "Media & Creative",
  technical: "Technical", "community-external": "Community & External", "secretary-treasurer": "Secretary Treasurer",
  verified: "Verified", league: "Tech League", "league-software": "TL · Software Development", "league-uiux": "TL · UI/UX", "league-business": "TL · Business Plan",
  "flag-hunter": "Flag Hunter",
};

/** A division's role, by the division's name as staff set it on the tag. */
const divisionRoles = new Map<string, DiscordRoleKey>(divisionKeys.map((key) => [discordRoleLabels[key], key]));

/** A Tech League category's role, by the team's track (#630). */
export const leagueRoleKeys = { software: "league-software", uiux: "league-uiux", business: "league-business" } as const satisfies Record<LeagueTrack, DiscordRoleKey>;

/** Role ID by key, for the keys the deployment set. A key left out is a role the site doesn't manage. */
export type DiscordRoleMap = Partial<Record<DiscordRoleKey, string>>;

const isRoleKey = (key: string): key is DiscordRoleKey => (discordRoleKeys as readonly string[]).includes(key);

/**
 * Reads `DISCORD_ROLE_IDS`: `key=id` pairs separated by commas or spaces, for example
 * `member=1570125291073048617,core=1570054875054870619`. Unset means no role sync. Anything malformed turns the whole
 * map off, with a reason staff can act on, rather than managing some roles by a guess.
 */
export function discordRoleMap(env: DiscordEnv): { map: DiscordRoleMap | null; problem: string | null } {
  const value = env[discordRoleEnvName]?.trim() ?? "";
  if (!value) return { map: null, problem: null };
  const invalid = (reason: string) => ({ map: null, problem: `${discordRoleEnvName} tidak valid: ${reason}` });
  const map: DiscordRoleMap = {};
  const ids = new Set<string>();
  for (const [index, entry] of value.split(/[\s,]+/).filter(Boolean).entries()) {
    const [key, id, extra] = entry.split("=");
    if (extra !== undefined || !key || !id) return invalid(`isian ke-${index + 1} bukan pasangan peran=ID.`);
    if (!isRoleKey(key)) return invalid(`peran "${key.slice(0, 40)}" tidak dikenal. Pilihannya: ${discordRoleKeys.join(", ")}.`);
    if (!/^\d{17,20}$/.test(id)) return invalid(`ID peran ${key} bukan ID Discord.`);
    if (map[key]) return invalid(`peran ${key} disebut dua kali.`);
    if (ids.has(id)) return invalid(`ID peran ${key} sudah dipakai peran lain.`);
    map[key] = id;
    ids.add(id);
  }
  return { map, problem: null };
}

/**
 * What the site knows about an account that decides its roles. `onboarded` is false for an account without a member
 * profile, such as a Tech League participant who isn't a member; `leagueTrack` is the track of its team this season, or
 * null when it has none or the team withdrew. `flagHunter` is whether it solved the Discord flag task (#967).
 */
export type DiscordRoleFacts = {
  onboarded: boolean; active: boolean; memberType?: MemberType | null; division?: string | null; tagConfirmed: boolean;
  leagueTrack?: LeagueTrack | null; flagHunter?: boolean;
};

/**
 * The roles an account should have: none while deactivated. A member who finished onboarding holds Member and Verified,
 * and with a tag staff set or confirmed, Core Team or BoD and the division's role; a tag a member chose themselves
 * before #156 counts for nothing. Anyone in a team this season holds Tech League and their category's role (#630),
 * whether or not they are a member, and who solved the Discord flag task holds Flag Hunter (#967). In display order.
 */
export function wantedRoleKeys(facts: DiscordRoleFacts): DiscordRoleKey[] {
  if (!facts.active) return [];
  const keys: DiscordRoleKey[] = [];
  if (facts.onboarded) {
    keys.push("member", "verified");
    if (facts.tagConfirmed && (facts.memberType === "core" || facts.memberType === "bod")) {
      keys.push(facts.memberType);
      const division = facts.division ? divisionRoles.get(facts.division) : undefined;
      if (division) keys.push(division);
    }
  }
  if (facts.leagueTrack) keys.push("league", leagueRoleKeys[facts.leagueTrack]);
  if (facts.flagHunter) keys.push("flag-hunter");
  return discordRoleKeys.filter((key) => keys.includes(key));
}

/** The managed roles among a member's role IDs, by key, in display order. */
export function managedRoleKeys(map: DiscordRoleMap, roleIds: readonly string[]): DiscordRoleKey[] {
  const held = new Set(roleIds);
  return discordRoleKeys.filter((key) => { const id = map[key]; return id !== undefined && held.has(id); });
}

/**
 * What to change on a member who holds `roleIds`: managed roles they lack and should have, and managed roles they hold
 * and shouldn't. Roles outside the map, such as those staff give by hand in Discord, are never in either list.
 */
export function roleChanges(map: DiscordRoleMap, wanted: readonly DiscordRoleKey[], roleIds: readonly string[]) {
  const held = new Set(managedRoleKeys(map, roleIds));
  return {
    add: discordRoleKeys.filter((key) => map[key] !== undefined && wanted.includes(key) && !held.has(key)),
    remove: discordRoleKeys.filter((key) => held.has(key) && !wanted.includes(key)),
  };
}

/** "Member · Core Team · Technical" for staff, in display order. */
export function discordRolesLabel(keys: readonly string[]) {
  return discordRoleKeys.filter((key) => keys.includes(key)).map((key) => discordRoleLabels[key]).join(" · ");
}
