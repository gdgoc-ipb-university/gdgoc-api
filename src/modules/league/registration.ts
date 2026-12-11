import { and, eq, inArray } from "drizzle-orm";
import { t } from "elysia";
import { guidebookFor } from "../../../packages/shared/src/lib/league-guidebook";
import { amountDue } from "../../../packages/shared/src/lib/league-payment";
import { leagueSeason, leagueTeamSize } from "../../../packages/shared/src/lib/league-team";
import { payByFor, payByOf, paymentOpen, teamRegistrationClosed, waveAt, waveBreakAt, waveBreakMessage } from "../../../packages/shared/src/lib/tech-league";
import { leagueParticipants, leaguePaymentLog, leagueTeams } from "../../db/schema/league";
import { ApiError, mutation } from "../../functions";
import { profileName } from "./file-context";
import { myTeam } from "./manage";
import { lockOf, paidAttempt } from "./mine";
import { summarizeTeam } from "./payment-summary";
import { membersOf, notifyTeam, requireTeamRegistration } from "./teams";

function fail(code: string, message: string): never {
  throw new ApiError(code, message, code === "FORBIDDEN" ? 403 : code === "VALIDATION" ? 400 : 409);
}

// The captain's Daftar button. A live lock keeps its price and deadline even when the wave has changed.
export const register = mutation({
  args: t.Object({ accepted: t.Boolean() }),
  handler: async (ctx, { accepted }) => {
    const { user, team } = await myTeam(ctx);
    if (team.captainId !== user.id) fail("FORBIDDEN", "Kapten timmu yang mendaftarkan tim.");
    const now = Date.now();
    if (team.registration?.paid || (team.registrationLock && now <= payByOf(team.registrationLock)) || await paidAttempt(ctx, team.id)) return lockOf(team);
    requireTeamRegistration(ctx);
    // Inside the window there is a wave, except in a break between two (#825), which names when the next one opens;
    // staging's early opening has none after the last one.
    const wave = waveAt(now, ctx.config.leagueTeamsOpen);
    if (!wave) {
      const gap = waveBreakAt(now);
      fail("CLOSED", gap ? waveBreakMessage(gap) : teamRegistrationClosed.closed);
    }
    const rows = await membersOf(ctx, team.id);
    if (rows.length < leagueTeamSize.min || rows.length > leagueTeamSize.max) fail("INCOMPLETE", `Tim perlu ${leagueTeamSize.min} sampai ${leagueTeamSize.max} anggota untuk mendaftar.`);
    const participants = await ctx.db.select({ ownerId: leagueParticipants.ownerId }).from(leagueParticipants)
      .where(and(eq(leagueParticipants.season, leagueSeason), inArray(leagueParticipants.ownerId, rows.map((row) => row.ownerId))));
    const confirmed = new Set(participants.map((row) => row.ownerId));
    const missing: string[] = [];
    for (const row of rows) if (!confirmed.has(row.ownerId)) missing.push(await profileName(ctx, row.ownerId));
    if (missing.length) fail("INCOMPLETE", `Belum semua anggota melengkapi profil peserta: ${missing.join(", ")}.`);
    const guidebookAccepted = guidebookFor(team.track) !== null;
    if (!accepted) fail("VALIDATION", `Centang persetujuan ${guidebookAccepted ? "guidebook dan " : ""}Syarat Penggunaan untuk mendaftar.`);
    const registrationLock = { wave: wave.key, price: wave.price, ...(paymentOpen(now) && { payBy: payByFor(now) }), lockedAt: now, lockedBy: user.id, termsAcceptedAt: now, guidebookAccepted };
    await ctx.db.update(leagueTeams).set({ registrationLock, updatedAt: now }).where(eq(leagueTeams.id, team.id));
    // The payment log's first event for the team (#838): the wave, its price and the deadline to pay.
    await ctx.db.insert(leaguePaymentLog).values({
      at: now, rebuilt: false,
      teamId: team.id, season: team.season, kind: "locked", actor: "captain", actorId: user.id, source: "captain", wave: wave.key,
      price: amountDue(registrationLock, ctx.config.leaguePaymentTest) ?? undefined, payBy: payByOf(registrationLock), key: `lock:${team.id}:${now}`,
    });
    await summarizeTeam(ctx, team.id);
    await notifyTeam(ctx, team.id);
    return lockOf({ ...team, registrationLock });
  },
});
