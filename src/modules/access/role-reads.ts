import { and, desc, eq, inArray, isNull, ne, notExists, or, sql } from "drizzle-orm";
import { t } from "elysia";
import { memberTagLabel } from "../../../packages/shared/src/lib/onboarding";
import { isPermission } from "../../../packages/shared/src/lib/permissions";
import { isOwner } from "../../auth/accounts";
import { authUser } from "../../db/schema/auth";
import { memberProfiles as p, roleAssignments as a, roles } from "../../db/schema/members";
import { unique } from "../../db/unique";
import { query } from "../../functions";
import { confirmedDivision, requirePermission } from "./permissions";

const roleFields = {
  id: roles.id, name: roles.name, description: roles.description, permissions: roles.permissions,
  tagDivision: roles.tagDivision, system: roles.system, updatedAt: roles.updatedAt,
};
function roleView(role: Pick<typeof roles.$inferSelect, keyof typeof roleFields>) {
  return { ...role, permissions: role.permissions.filter(isPermission), system: Boolean(role.system) };
}
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, "id");

export const get = query({
  args: t.Object({ id: t.String() }),
  handler: async (ctx, { id }) => {
    await requirePermission(ctx, "roles.manage");
    if (id.includes("\0")) return null; // A URL segment can contain NUL; a Postgres text ID cannot.
    const { db } = ctx;
    const [role] = await db.select(roleFields).from(roles).where(eq(roles.id, id));
    if (!role) return null;
    const members = await db.select({
      ownerId: a.ownerId, name: sql<string>`coalesce(${p.fullName}, '')`, since: a.assignedAt,
      active: sql<boolean>`coalesce(${p.completedAt}, 0) <> 0 and coalesce(${p.deactivatedAt}, 0) = 0`,
    }).from(a).leftJoin(p, eq(p.ownerId, a.ownerId)).where(eq(a.roleId, id)).orderBy(a.creationTime, a.id);
    const byTag = role.tagDivision ? await db.select({ ownerId: p.ownerId, name: p.fullName }).from(p)
      .where(and(eq(p.division, role.tagDivision), ne(p.completedAt, 0), or(isNull(p.deactivatedAt), eq(p.deactivatedAt, 0)),
        ne(p.tagConfirmedAt, 0), inArray(p.memberType, ["core", "bod"]))).orderBy(p.creationTime, p.id) : [];
    return { ...roleView(role), members: members.sort(byName), byTag: byTag.sort(byName) };
  },
});

export const candidates = query({
  args: t.Object({ roleId: t.String(), search: t.String() }),
  handler: async (ctx, { roleId, search }) => {
    await requirePermission(ctx, "roles.manage");
    const term = search.trim();
    if (term.length < 2) return [];
    const words = term.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu);
    if (!words) return [];
    const { db } = ctx;
    const text = sql`to_tsvector('simple', ${p.fullName})`;
    const prefix = sql`to_tsquery('simple', ${words.map(word => `${word}:*`).join(" & ")})`;
    const rank = sql<number>`ts_rank_cd(${text}, ${prefix})`.as("rank");
    // The 25-name search window comes before eligibility (including whether an account still exists).
    const found = db.select({ rank, id: p.id, creationTime: p.creationTime, ownerId: p.ownerId, name: p.fullName,
      memberType: p.memberType, division: p.division, completedAt: p.completedAt, deactivatedAt: p.deactivatedAt,
    }).from(p).where(sql`${text} @@ ${prefix}`).orderBy(desc(rank), desc(p.creationTime), desc(p.id)).limit(25).as("found");
    const rows = await db.select({ ownerId: found.ownerId, name: found.name, memberType: found.memberType,
      division: found.division, email: authUser.email, verified: authUser.emailVerified,
    }).from(found).innerJoin(authUser, eq(authUser.id, found.ownerId))
      .where(and(ne(found.completedAt, 0), or(isNull(found.deactivatedAt), eq(found.deactivatedAt, 0)),
        notExists(db.select({ id: a.id }).from(a).where(and(eq(a.ownerId, found.ownerId), eq(a.roleId, roleId))))))
      .orderBy(desc(found.rank), desc(found.creationTime), desc(found.id));
    const picked: { ownerId: string; name: string; tag: string }[] = [];
    for (const row of rows) {
      if (isOwner(row.email, row.verified, ctx.config.ownerEmails)) continue;
      picked.push({ ownerId: row.ownerId, name: row.name, tag: memberTagLabel(row.memberType ?? "member", row.division) });
      if (picked.length === 10) break;
    }
    return picked;
  },
});

export const memberRoles = query({
  args: t.Object({ ownerId: t.String() }),
  handler: async (ctx, { ownerId }) => {
    await requirePermission(ctx, "roles.manage");
    const { db } = ctx;
    const member = unique(await db.select({ profile: p, email: authUser.email, verified: authUser.emailVerified }).from(p)
      .innerJoin(authUser, eq(authUser.id, p.ownerId)).where(eq(p.ownerId, ownerId)).limit(2), "profile for account");
    if (!member?.profile.completedAt) return null;
    const division = confirmedDivision(member.profile);
    const rows = await db.select(roleFields).from(roles).orderBy(roles.creationTime, roles.id);
    const assignments = await db.select({ roleId: a.roleId, since: a.assignedAt }).from(a)
      .where(eq(a.ownerId, ownerId)).orderBy(a.roleId, a.creationTime, a.id);
    const given = new Map(assignments.map(row => [row.roleId, row.since]));
    return {
      owner: isOwner(member.email, member.verified, ctx.config.ownerEmails), active: !member.profile.deactivatedAt,
      roles: rows.sort(byName).map(role => ({ ...roleView(role), since: given.get(role.id) ?? null,
        held: given.has(role.id) ? "hand" as const : role.tagDivision && role.tagDivision === division ? "tag" as const : null,
      })),
    };
  },
});
