import { and, count, eq, exists, isNull, ne, or, sql } from "drizzle-orm";
import { t } from "elysia";
import { maintenanceMessage, type MaintenancePart, pausedAt } from "../../../packages/shared/src/lib/league-maintenance";
import { normalizeParticipant, validateParticipant } from "../../../packages/shared/src/lib/league-participant";
import { inviteCodeFrom, leagueSeason, leagueTeamSize, newInviteCode, newTeamCode, normalizeTeamName, teamNameProblem, trackName } from "../../../packages/shared/src/lib/league-team";
import { wibLabel } from "../../../packages/shared/src/lib/league-time";
import { opensAtTime } from "../../../packages/shared/src/lib/schedule";
import { teamRegistrationClosed, teamRegistrationState, techLeague } from "../../../packages/shared/src/lib/tech-league";
import { leagueParticipants, leaguePayments, leagueTeamMembers, leagueTeams, leagueTracks } from "../../db/schema/league";
import { institutionKinds } from "../../db/schema/members";
import { ApiError, mutation, type MutationCtx, query, type QueryCtx } from "../../functions";
import { requireLeagueAccount, requireParticipant } from "../access/permissions";
import { profileName } from "./file-context";

export const trackArg = t.Union(leagueTracks.map((track) => t.Literal(track)));
export const maintenance = query({ args: t.Object({}), handler: async ({ config }) => config.leagueMaintenance });
export const opensEarly = query({ args: t.Object({}), handler: async ({ config }) => config.leagueTeamsOpen });

export function requireNoMaintenance({ config }: QueryCtx, part: MaintenancePart) {
  const window = config.leagueMaintenance;
  if (window && pausedAt(window, Date.now()).includes(part)) {
    throw new ApiError("MAINTENANCE", maintenanceMessage([part], window.until, window.kind), 409);
  }
}

export function requireTeamRegistration(ctx: QueryCtx) {
  requireNoMaintenance(ctx, "registration");
  const state = teamRegistrationState(Date.now(), ctx.config.leagueTeamsOpen);
  if (state !== "open") throw new ApiError("CLOSED", teamRegistrationClosed[state], 409);
}

export function notifyTeam(ctx: QueryCtx, teamId: string, also: string[] = []) {
  return notify(ctx, `team:${teamId}`, ["league.mine", ...also]);
}

export async function notify({ db }: QueryCtx, topic: string, queries: string[]) {
  const payload = JSON.stringify({ topic, queries });
  await db.execute(sql`select pg_notify('live', ${payload})`);
}

export async function membershipOf({ db }: QueryCtx, ownerId: string, season: string = leagueSeason): Promise<typeof leagueTeamMembers.$inferSelect | null> {
  const [row] = await db.select().from(leagueTeamMembers)
    .where(and(eq(leagueTeamMembers.ownerId, ownerId), eq(leagueTeamMembers.season, season)))
    .orderBy(leagueTeamMembers.creationTime, leagueTeamMembers.id).limit(1);
  return row ?? null;
}

export function membersOf({ db }: QueryCtx, teamId: string) {
  return db.select().from(leagueTeamMembers).where(eq(leagueTeamMembers.teamId, teamId))
    .orderBy(leagueTeamMembers.joinedAt, leagueTeamMembers.creationTime, leagueTeamMembers.id);
}

export async function teamName({ db }: QueryCtx, raw: string, id?: string) {
  const name = normalizeTeamName(raw);
  const problem = teamNameProblem(name);
  if (problem) throw new ApiError("VALIDATION", problem);
  const [taken] = await db.select({ id: leagueTeams.id }).from(leagueTeams).where(and(
    eq(leagueTeams.season, leagueSeason), id ? ne(leagueTeams.id, id) : undefined,
    sql`lower(${leagueTeams.name} collate "und-x-icu") = ${name.toLowerCase()}`,
  )).limit(1);
  if (taken) throw new ApiError("VALIDATION", `Nama tim “${name}” sudah dipakai tim lain.`, 409);
  return name;
}

export async function uniqueCode({ db }: QueryCtx, kind: "code" | "inviteToken") {
  for (let attempt = 0; attempt < 8; attempt++) {
    const code = kind === "code" ? newTeamCode() : newInviteCode();
    const [taken] = await db.select({ id: leagueTeams.id }).from(leagueTeams).where(eq(leagueTeams[kind], code)).limit(1);
    if (!taken) return code;
  }
  throw new ApiError("RETRY", `Belum bisa membuat kode ${kind === "code" ? "tim" : "undangan"}. Coba lagi.`, 409);
}

async function invitedTeam({ db }: QueryCtx, input: string) {
  const code = inviteCodeFrom(input);
  if (!code) return null;
  const [team] = await db.select().from(leagueTeams).where(eq(leagueTeams.inviteToken, code))
    .orderBy(leagueTeams.creationTime, leagueTeams.id).limit(1);
  return team?.season === leagueSeason ? team : null;
}

export const invite = query({
  args: t.Object({ code: t.String() }),
  handler: async (ctx, { code }) => {
    const { user } = await requireParticipant(ctx);
    const team = await invitedTeam(ctx, code);
    if (!team) return null;
    const rows = await membersOf(ctx, team.id), mine = await membershipOf(ctx, user.id);
    const otherTeam = mine && mine.teamId !== team.id
      ? (await ctx.db.select({ name: leagueTeams.name }).from(leagueTeams).where(eq(leagueTeams.id, mine.teamId)))[0]?.name ?? "tim lain" : null;
    return {
      name: team.name, trackName: trackName(team.track), captain: team.captainId ? await profileName(ctx, team.captainId) : null,
      members: rows.length, max: leagueTeamSize.max, full: rows.length >= leagueTeamSize.max, joined: mine?.teamId === team.id, otherTeam,
    };
  },
});

export const teamsRegistered = query({
  args: t.Object({}),
  handler: async ({ db }) => {
    const paid = db.select({ id: leaguePayments.id }).from(leaguePayments).where(and(
      eq(leaguePayments.teamId, leagueTeams.id), eq(leaguePayments.status, "paid"), eq(leaguePayments.season, leagueSeason),
    ));
    const [row] = await db.select({ total: count() }).from(leagueTeams).where(and(
      eq(leagueTeams.season, leagueSeason), isNull(leagueTeams.withdrawnAt),
      // #>> '{}' also unwraps a JSON string written by the original Bun/Drizzle adapter.
      or(sql`(${leagueTeams.registration} #>> '{}')::jsonb->>'paid' = 'true'`, exists(paid)),
    ));
    return row.total;
  },
});

export const profileClosed = `Pendaftaran Tech League dibuka ${wibLabel(opensAtTime(techLeague.registration))}. Profil peserta bisa diisi mulai saat itu.`;

export const saveProfile = mutation({
  args: t.Object({ fullName: t.String(), institutionKind: t.Union(institutionKinds.map((kind) => t.Literal(kind))), campus: t.String(), studyProgram: t.String() }),
  handler: async (ctx, args) => {
    const { user, participant } = await requireLeagueAccount(ctx);
    requireNoMaintenance(ctx, "registration");
    if (teamRegistrationState(Date.now(), ctx.config.leagueTeamsOpen) === "upcoming") throw new ApiError("PROFILE_CLOSED", profileClosed, 409);
    const values = normalizeParticipant(args);
    const errors = validateParticipant(values);
    if (Object.keys(errors).length) throw new ApiError("VALIDATION", "Periksa isian yang ditandai, lalu simpan lagi.", 400, errors);
    const profile = { ...values, institutionKind: args.institutionKind, updatedAt: Date.now() };
    if (participant) await ctx.db.update(leagueParticipants).set(profile).where(eq(leagueParticipants.id, participant.id));
    else await ctx.db.insert(leagueParticipants).values({ ownerId: user.id, season: leagueSeason, ...profile, completedAt: profile.updatedAt });
    const row = await membershipOf(ctx, user.id);
    if (row) await notifyTeam(ctx, row.teamId);
    return null;
  },
});

async function addMember(ctx: MutationCtx, teamId: string, participant: typeof leagueParticipants.$inferSelect, joinedAt: number) {
  const { ownerId } = participant;
  await ctx.db.insert(leagueTeamMembers).values({ teamId, season: leagueSeason, ownerId, joinedAt });
  if (participant.removal) await ctx.db.update(leagueParticipants).set({ removal: null }).where(eq(leagueParticipants.id, participant.id));
  await ctx.scheduler.runAfter(0, "discordRoles.syncOwner", { ownerId });
  await notifyTeam(ctx, teamId);
  return teamId;
}

export const create = mutation({
  args: t.Object({ name: t.String(), track: trackArg }),
  handler: async (ctx, args) => {
    const { user, participant } = await requireParticipant(ctx);
    requireTeamRegistration(ctx);
    if (await membershipOf(ctx, user.id)) throw new ApiError("IN_TEAM", "Kamu sudah punya tim Tech League musim ini.", 409);
    const now = Date.now();
    const [team] = await ctx.db.insert(leagueTeams).values({
      season: leagueSeason, name: await teamName(ctx, args.name), track: args.track, code: await uniqueCode(ctx, "code"), inviteToken: await uniqueCode(ctx, "inviteToken"),
      captainId: user.id, createdBy: user.id, createdAt: now, updatedAt: now,
    }).returning({ id: leagueTeams.id });
    return addMember(ctx, team.id, participant, now);
  },
});

export const join = mutation({
  args: t.Object({ code: t.String() }),
  handler: async (ctx, { code }) => {
    const { user, participant } = await requireParticipant(ctx);
    requireTeamRegistration(ctx);
    const team = await invitedTeam(ctx, code);
    if (!team) throw new ApiError("NOT_FOUND", "Kode undangan ini tidak berlaku. Minta kode terbaru ke kapten timmu.", 404);
    const mine = await membershipOf(ctx, user.id);
    if (mine?.teamId === team.id) return team.id;
    if (mine) throw new ApiError("IN_TEAM", "Kamu sudah punya tim Tech League musim ini. Keluar dulu dari tim itu untuk bergabung.", 409);
    if ((await membersOf(ctx, team.id)).length >= leagueTeamSize.max) throw new ApiError("FULL", `Tim ini sudah penuh (${leagueTeamSize.max} orang).`, 409);
    const now = Date.now();
    await ctx.db.update(leagueTeams).set({ updatedAt: now, captainId: team.captainId ?? user.id }).where(eq(leagueTeams.id, team.id));
    return addMember(ctx, team.id, participant, now);
  },
});
