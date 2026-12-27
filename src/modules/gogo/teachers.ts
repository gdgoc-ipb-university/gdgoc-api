import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { t } from "elysia";
import { isSnowflake } from "../../../packages/shared/src/lib/gogo";
import { matchesSearch } from "../../../packages/shared/src/lib/list-params";
import { pageSlice } from "../../../packages/shared/src/lib/member-table";
import { gogoTeachers } from "../../db/schema/gogo";
import { memberProfiles } from "../../db/schema/members";
import { nameSearch } from "../../db/search";
import { ApiError, mutation, query, type QueryCtx } from "../../functions";
import { requirePermission } from "../access/permissions";
import { currentLinks } from "../discord/linking";
import { accountNames, discordNames } from "./names";
import { audit, nextVersion } from "./store";

/** Members who linked Discord, found by name or by Discord username. */
export async function linkedMatches(ctx: QueryCtx, term: string, limit: number, username = false) {
  const search = nameSearch(term);
  if (!search) return [];
  const profile = memberProfiles, link = currentLinks(ctx).as("link");
  const columns = { name: profile.fullName, discordId: link.discordId, username: link.username, status: link.joinStatus };
  // Postgres treats a dotted username as one hostname, but nameSearch splits the query at punctuation.
  const { match, rank } = search(username ? sql<string>`translate(${link.username}, '._', '  ')` : profile.fullName);
  const source = username ? link : profile;
  return ctx.db.select(columns).from(link).innerJoin(profile, eq(profile.ownerId, link.ownerId))
    .where(match).orderBy(desc(rank), desc(source.creationTime), desc(source.id)).limit(limit);
}

export const teachers = query({
  args: t.Object({ search: t.String(), page: t.Number(), pageSize: t.Number() }),
  handler: async (ctx, { search, page, pageSize }) => {
    await requirePermission(ctx, "gogo.manage");
    const all = await ctx.db.select().from(gogoTeachers).where(isNull(gogoTeachers.removedAt))
      .orderBy(desc(gogoTeachers.allowedAt), gogoTeachers.creationTime, gogoTeachers.id);
    const term = search.trim().slice(0, 80);
    const linked = new Set(term.length >= 2 ? (await linkedMatches(ctx, term, 50)).map((row) => row.discordId) : []);
    const found = term ? all.filter((row) => linked.has(row.discordId) || matchesSearch(term, row.name, row.discordId)) : all;
    const slice = pageSlice(found.length, page, pageSize);
    const discordName = discordNames(ctx), accountName = accountNames(ctx);
    const rows = await Promise.all(found.slice(slice.start, slice.end).map(async (row) => {
      const admin = row.allowedBy.startsWith("discord:") ? row.allowedBy.slice("discord:".length) : null;
      return {
        discordId: row.discordId, name: await discordName(row.discordId), allowedAt: row.allowedAt,
        // An import may not know who allowed a teacher: "discord:" without an id.
        allowedBy: admin !== null ? { via: "discord" as const, name: admin ? (await discordName(admin)) ?? admin : null } : { via: "dashboard" as const, name: await accountName(row.allowedBy) },
      };
    }));
    return { rows, all: all.length, total: found.length, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount };
  },
});

/**
 * Owners and moderators: members found by their name or their Discord username (#673) who linked Discord, joined the
 * server and aren't teachers yet, at most 10, for the allow form. Two search index reads of 25 at most, name matches
 * first, rather than every Discord link.
 */
export const teacherCandidates = query({
  args: t.Object({ search: t.String() }),
  handler: async (ctx, { search }) => {
    await requirePermission(ctx, "gogo.teachers.manage");
    const term = search.trim();
    if (term.length < 2) return [];
    const pairs = [...await linkedMatches(ctx, term, 25), ...await linkedMatches(ctx, term, 25, true)];
    const ids = pairs.flatMap(({ discordId }) => discordId ? [discordId] : []);
    const existing = await ctx.db.select({ id: gogoTeachers.discordId }).from(gogoTeachers)
      .where(and(inArray(gogoTeachers.discordId, ids), isNull(gogoTeachers.removedAt)));
    const allowed = new Set(existing.map(({ id }) => id));
    const found = new Map<string, { discordId: string; name: string; username: string | null }>();
    for (const { name, discordId, username, status } of pairs) {
      if (!name || !discordId || status !== "joined" || found.has(discordId) || allowed.has(discordId)) continue;
      found.set(discordId, { discordId, name, username });
      if (found.size === 10) break;
    }
    return [...found.values()];
  },
});

/** Lets a Discord member teach Gogo rules: owners and moderators here, as a server Administrator can in Discord. */
export const allowTeacher = mutation({
  args: t.Object({ discordId: t.String() }),
  handler: async (ctx, args) => {
    const actor = await requirePermission(ctx, "gogo.teachers.manage");
    const discordId = args.discordId.trim();
    if (!isSnowflake(discordId)) throw new ApiError("INVALID", "Itu bukan ID Discord: 17 sampai 20 angka.", 400);
    const [row] = await ctx.db.select().from(gogoTeachers).where(eq(gogoTeachers.discordId, discordId)).limit(1);
    if (row && row.removedAt === null) return null;
    const version = await nextVersion(ctx), now = Date.now();
    if (row) await ctx.db.update(gogoTeachers).set({ removedAt: null, allowedAt: now, allowedBy: actor.user.id, version }).where(eq(gogoTeachers.id, row.id));
    else await ctx.db.insert(gogoTeachers).values({ discordId, allowedAt: now, allowedBy: actor.user.id, version });
    await audit(ctx, { via: "dashboard", actorId: actor.user.id, action: "teacherAllowed", target: discordId });
    return null;
  },
});

/** Stops a teacher from teaching; the rules they taught stay until staff delete them. Owners and moderators. */
export const removeTeacher = mutation({
  args: t.Object({ discordId: t.String() }),
  handler: async (ctx, { discordId }) => {
    const actor = await requirePermission(ctx, "gogo.teachers.manage");
    const [row] = await ctx.db.select().from(gogoTeachers).where(eq(gogoTeachers.discordId, discordId)).limit(1);
    if (!row || row.removedAt !== null) throw new ApiError("NOT_FOUND", "Pengajar ini sudah tidak ada.", 404);
    await ctx.db.update(gogoTeachers).set({ removedAt: Date.now(), version: await nextVersion(ctx) }).where(eq(gogoTeachers.id, row.id));
    await audit(ctx, { via: "dashboard", actorId: actor.user.id, action: "teacherRemoved", target: discordId });
    return null;
  },
});
