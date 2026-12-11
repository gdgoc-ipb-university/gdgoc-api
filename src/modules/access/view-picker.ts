import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import { t } from "elysia";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { authUser } from "../../db/schema/auth";
import { leagueParticipants } from "../../db/schema/league";
import { memberProfiles, roles as roleTable } from "../../db/schema/members";
import { query, type QueryCtx } from "../../functions";
import { requirePermission, type AccountAccess } from "./permissions";
import { asRoleSubject, roleSubjectFields, viewRefusal, viewSubject } from "./view-subject";

async function pickable(ctx: QueryCtx, actor: AccountAccess, ownerId: string) {
  const subject = await viewSubject(ctx, { kind: "user", ownerId });
  if (subject?.kind !== "user") return null;
  return { ownerId, name: subject.name, email: subject.email, kind: subject.category, refusal: viewRefusal(actor, subject) };
}

export const target = query({
  args: t.Object({ ownerId: t.String() }),
  handler: async (ctx, { ownerId }) => pickable(ctx, await requirePermission(ctx, "impersonate.view"), ownerId),
});

const maxTargets = 8;
export const targets = query({
  args: t.Object({ search: t.String() }),
  handler: async (ctx, { search }) => {
    const actor = await requirePermission(ctx, "impersonate.view");
    const term = search.trim().slice(0, 100);
    if (term.length < 2) return [];
    if (term.includes("@")) {
      if (term.includes("\0")) return [];
      const [user] = await ctx.db.select({ id: authUser.id }).from(authUser).where(eq(authUser.email, term.toLowerCase()));
      const row = user && await pickable(ctx, actor, user.id);
      return row ? [row] : [];
    }
    const words = term.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu);
    if (!words) return [];
    const prefix = sql`to_tsquery('simple', ${words.map(word => `${word}:*`).join(" & ")})`;
    const searchNames = (table: typeof memberProfiles | typeof leagueParticipants, scope?: SQL) => {
      const text = sql`to_tsvector('simple', ${table.fullName})`;
      return ctx.db.select({ ownerId: table.ownerId }).from(table).where(and(scope, sql`${text} @@ ${prefix}`))
        .orderBy(desc(sql`ts_rank_cd(${text}, ${prefix})`), desc(table.creationTime), desc(table.id)).limit(maxTargets);
    };
    // Convex ranked the two indexes independently, then preferred member matches and deduplicated before loading accounts.
    const ids = new Set<string>();
    for (const row of await searchNames(memberProfiles)) ids.add(row.ownerId);
    if (ids.size < maxTargets) {
      for (const row of await searchNames(leagueParticipants, eq(leagueParticipants.season, leagueSeason))) {
        ids.add(row.ownerId);
        if (ids.size === maxTargets) break;
      }
    }
    return (await Promise.all(Array.from(ids, id => pickable(ctx, actor, id)))).filter(row => row !== null);
  },
});

export const roles = query({
  args: t.Object({}),
  handler: async (ctx) => {
    const actor = await requirePermission(ctx, "impersonate.view");
    const rows = await ctx.db.select(roleSubjectFields).from(roleTable).orderBy(roleTable.creationTime, roleTable.id);
    rows.sort((a, b) => a.name.localeCompare(b.name, "id"));
    return [null, ...rows].map(row => {
      const subject = asRoleSubject(row);
      return { roleId: subject.roleId, name: subject.name, keys: subject.permissions.size, refusal: viewRefusal(actor, subject) };
    });
  },
});
