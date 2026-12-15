import { asc, eq } from "drizzle-orm";
import { Elysia, t } from "elysia";
import { admission, closedMessage, type JoinPath, normalizeOprecMessage, oprecClosed, oprecMessageProblem } from "../../../packages/shared/src/lib/member-oprec";
import { isOwner } from "../../auth/accounts";
import type { Tx } from "../../db/client";
import { authUser } from "../../db/schema/auth";
import { memberOprec, memberProfiles } from "../../db/schema/members";
import { unique } from "../../db/unique";
import { ApiError, mutation, type MutationCtx, query } from "../../functions";
import { type RouteDeps, serve } from "../../routes";
import { logAccess } from "../access/access-log";
import { requirePermission } from "../access/permissions";

// The member oprec (gdgoc-web#464, its docs/decisions/0018-member-oprec-owners-switch.md), from convex/memberOprec.ts:
// one row that owners change from Anggota. While it is closed, nobody new can finish the kenalan, except on Tech
// League's path during its team registration.

async function oprecRow(db: Tx): Promise<typeof memberOprec.$inferSelect | null> {
  const [row] = await db.select().from(memberOprec).orderBy(asc(memberOprec.creationTime), asc(memberOprec.id)).limit(1);
  return row ?? null;
}

/** The setting as anyone may read it. With no row, as on a fresh database, the oprec is closed. */
export async function readOprec(db: Tx) {
  const row = await oprecRow(db);
  return { open: row?.open ?? false, message: row?.message ?? null, updatedAt: row?.updatedAt ?? null, updatedBy: row?.updatedBy ?? null };
}

/**
 * Public, for onboarding and the pages: whether the oprec is open and its message. `leagueOpenEarly` tells onboarding
 * that this deployment opens Tech League's team registration early (staging only), as `league.mine` tells Daftar.
 */
export const status = query({
  args: t.Object({}),
  handler: async ({ db, config }) => {
    const { open, message } = await readOprec(db);
    return { open, message, leagueOpenEarly: config.leagueTeamsOpen };
  },
});

/** For the owners' switch on Anggota: the setting and the name of whoever changed it last. */
export const panel = query({
  args: t.Object({}),
  handler: async (ctx) => {
    await requirePermission(ctx, "members.oprec");
    const { updatedBy, ...oprec } = await readOprec(ctx.db);
    if (!updatedBy) return { ...oprec, updatedBy: null };
    const profile = unique(await ctx.db.select({ name: memberProfiles.fullName }).from(memberProfiles)
      .where(eq(memberProfiles.ownerId, updatedBy)).limit(2), "profile for owner");
    const [account] = profile ? [] : await ctx.db.select({ name: authUser.name }).from(authUser).where(eq(authUser.id, updatedBy));
    return { ...oprec, updatedBy: profile?.name || account?.name || "Pemilik" };
  },
});

const state = (open: boolean) => (open ? "open" : "closed");

/**
 * Opens or closes the oprec and sets its message, owners only. A save that changes nothing writes nothing; otherwise
 * the state and the message are logged as separate access changes, like other staff changes.
 */
export const set = mutation({
  args: t.Object({ open: t.Boolean(), message: t.String() }),
  handler: async (ctx, args) => {
    const actor = await requirePermission(ctx, "members.oprec");
    const message = normalizeOprecMessage(args.message);
    const problem = oprecMessageProblem(message);
    if (problem) throw new ApiError("VALIDATION", problem, 400, { message: problem });
    const row = await oprecRow(ctx.db);
    const was = { open: row?.open ?? false, message: row?.message ?? "" };
    if (was.open === args.open && was.message === message) return null;
    const doc = { open: args.open, message: message || null, updatedBy: actor.user.id, updatedAt: Date.now() };
    if (row) await ctx.db.update(memberOprec).set(doc).where(eq(memberOprec.id, row.id));
    else await ctx.db.insert(memberOprec).values(doc);
    const entry = { actorId: actor.user.id, targetId: "" };
    if (was.open !== args.open) await logAccess(ctx, { ...entry, change: "memberOprec", from: state(was.open), to: state(args.open) });
    if (was.message !== message) await logAccess(ctx, { ...entry, change: "memberOprecMessage", from: was.message, to: message });
    return null;
  },
});

/**
 * The gate on the save that first completes a kenalan (`members.saveStep`): returns the fields the completed profile
 * takes, or refuses with OPREC_CLOSED. Owners are always let in, so they can't lock themselves out of the dashboard
 * where the switch is. Completed profiles never get here, so existing members are never affected.
 */
export async function admitCompletion(ctx: MutationCtx, user: { email: string; emailVerified: boolean }, via: JoinPath | undefined) {
  const oprec = await readOprec(ctx.db);
  const admitted = admission({ open: oprec.open, via, now: Date.now(), leagueEarly: ctx.config.leagueTeamsOpen });
  if (admitted === "league") return { joinedVia: "league" as const };
  if (admitted === "open" || isOwner(user.email, user.emailVerified, ctx.config.ownerEmails)) return {};
  throw new ApiError("OPREC_CLOSED", `${oprecClosed.title}, jadi perkenalan belum bisa diselesaikan. ${closedMessage(oprec.message)}`, 403);
}

export const memberOprecRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/memberOprec" })
  .post("/status", serve(deps, status), { body: status.args, detail: { tags: ["Members"] } })
  .post("/panel", serve(deps, panel), { body: panel.args, detail: { tags: ["Members"] } })
  .post("/set", serve(deps, set), { body: set.args, detail: { tags: ["Members"] } });
