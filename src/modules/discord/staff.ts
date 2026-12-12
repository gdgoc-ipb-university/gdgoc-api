import { and, eq, isNotNull } from "drizzle-orm";
import { Elysia, t } from "elysia";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import type { Config } from "../../config";
import { discordLinks, discordRoleRemovals } from "../../db/schema/discord";
import { leagueParticipants } from "../../db/schema/league";
import { memberProfiles } from "../../db/schema/members";
import { mutation, query } from "../../functions";
import { type RouteDeps, serve } from "../../routes";
import { requirePermission } from "../access/permissions";
import { currentLinkOf } from "./linking";
import { requestRoleSync } from "./sync";

export function roleSetup({ discord, discordRoles: { map, problem } }: Config) {
  return { configured: Boolean(discord && map), problem };
}

/** Only an explicit staff request moves a Discord retry forward. */
export const resync = mutation({
  args: t.Object({ ownerId: t.String() }),
  handler: async (ctx, { ownerId }) => {
    await requirePermission(ctx, "discord.resync");
    const setup = roleSetup(ctx.config);
    if (!setup.configured) return { started: false, message: setup.problem ?? "Sinkronisasi peran Discord belum disiapkan." };
    const link = await currentLinkOf(ctx, ownerId);
    if (!link) return { started: false, message: "Anggota ini belum menghubungkan Discord." };
    if (link.joinStatus !== "joined") return { started: false, message: "Anggota ini belum masuk server Discord, jadi perannya belum bisa diatur." };
    await requestRoleSync(ctx, link, { now: true });
    return { started: true, message: "Sinkronisasi dimulai. Hasilnya muncul di sini dalam beberapa detik." };
  },
});

export const health = query({
  args: t.Object({}),
  handler: async (ctx) => {
    await requirePermission(ctx, "members.view");
    const setup = roleSetup(ctx.config);
    if (!setup.configured) return { ...setup, failing: 0, failingMembers: [], removals: 0, removalError: null };
    const rows = await ctx.db.select({ ownerId: discordLinks.ownerId, member: memberProfiles.fullName, participant: leagueParticipants.fullName })
      .from(discordLinks).leftJoin(memberProfiles, eq(memberProfiles.ownerId, discordLinks.ownerId))
      .leftJoin(leagueParticipants, and(eq(leagueParticipants.ownerId, discordLinks.ownerId), eq(leagueParticipants.season, leagueSeason)))
      .where(isNotNull(discordLinks.roleError));
    const failures = rows.map(({ ownerId, member, participant }) => ({ ownerId, name: member ?? participant ?? "Member" }));
    const removals = await ctx.db.select({ lastError: discordRoleRemovals.lastError }).from(discordRoleRemovals)
      .where(isNotNull(discordRoleRemovals.lastError)).orderBy(discordRoleRemovals.requestedAt, discordRoleRemovals.id);
    return {
      ...setup, failing: failures.length, failingMembers: failures.sort((a, b) => a.name.localeCompare(b.name, "id")).slice(0, 5),
      removals: removals.length, removalError: removals.at(-1)?.lastError ?? null,
    };
  },
});

const detail = { tags: ["Discord roles"] };
export const discordRoleRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/discordRoles" })
  .post("/resync", serve(deps, resync), { body: resync.args, detail })
  .post("/health", serve(deps, health), { body: health.args, detail });
