import { eq } from "drizzle-orm";
import { authAccount, authUser } from "../../db/schema/auth";
import { discordLinks } from "../../db/schema/discord";
import { gogoTeachers } from "../../db/schema/gogo";
import { memberProfiles } from "../../db/schema/members";
import type { QueryCtx } from "../../functions";
import { matchesProvider } from "../discord/linking";

function cached(read: (id: string) => Promise<string | null>) {
  const names = new Map<string, Promise<string | null>>();
  return (id: string) => {
    if (!names.has(id)) names.set(id, read(id));
    return names.get(id)!;
  };
}

export function discordNames({ db }: QueryCtx) {
  return cached(async (discordId) => {
    const [member] = await db.select({ name: memberProfiles.fullName }).from(discordLinks)
      .innerJoin(authAccount, matchesProvider)
      .innerJoin(memberProfiles, eq(memberProfiles.ownerId, discordLinks.ownerId)).where(eq(discordLinks.discordId, discordId)).limit(1);
    if (member?.name) return member.name;
    const [teacher] = await db.select({ name: gogoTeachers.name }).from(gogoTeachers).where(eq(gogoTeachers.discordId, discordId)).limit(1);
    return teacher?.name ?? null;
  });
}

export function accountNames({ db }: QueryCtx) {
  return cached(async (ownerId) => {
    const [profile] = await db.select({ name: memberProfiles.fullName }).from(memberProfiles).where(eq(memberProfiles.ownerId, ownerId)).limit(1);
    if (profile?.name) return profile.name;
    const [account] = await db.select({ name: authUser.name }).from(authUser).where(eq(authUser.id, ownerId));
    return account?.name || null;
  });
}

/** Rule triggers must avoid linked members' names and usernames, and names sent by Gogo. */
export async function knownNames({ db }: QueryCtx) {
  const names = new Set<string>();
  const members = await db.select({ username: discordLinks.username, fullName: memberProfiles.fullName }).from(discordLinks)
    .innerJoin(authAccount, matchesProvider)
    .leftJoin(memberProfiles, eq(memberProfiles.ownerId, discordLinks.ownerId));
  for (const { username, fullName } of members) {
    if (username) names.add(username);
    for (const word of fullName?.split(/\s+/) ?? []) names.add(word);
  }
  for (const { name } of await db.select({ name: gogoTeachers.name }).from(gogoTeachers)) if (name) names.add(name);
  return [...names];
}
