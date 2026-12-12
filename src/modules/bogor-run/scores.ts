import { eq } from "drizzle-orm";
import { t } from "elysia";
import { ENGINE_VERSION, LIMITS, TICK_RATE, replayRun } from "../../../packages/shared/src/lib/bogor-run/engine";
import { shortName, unpackInputs, weekKey } from "../../../packages/shared/src/lib/bogor-run/leaderboard";
import type { Tx } from "../../db/client";
import { gameBests, gamePlayers, gameRuns, gameStats } from "../../db/schema/bogor-run";
import { unique } from "../../db/unique";
import { mutation } from "../../functions";
import { shownAccess } from "../access/permissions";
import { notifyBoard } from "./notice";
import { bestOf, rankOf, statsOf } from "./standings";
import { newNonce, signToken, verifyToken } from "./token";

const HOUR = 3_600_000;
/** How long after its simulated end a run can still be saved, and how far an honest clock may lag the simulation. */
const SUBMIT_WINDOW = 12 * HOUR, PACE = 0.97, PACE_GRACE = 1000;
const failures = {
  UNAUTHENTICATED: "Masuk dengan akun Google untuk menyimpan skor.",
  DEACTIVATED: "Akun ini sedang dinonaktifkan, jadi skornya tidak bisa disimpan.",
  INVALID: "Skor ini tidak cocok dengan permainannya, jadi tidak disimpan.",
  TOO_EARLY: "Skor ini terkirim lebih cepat dari lama permainannya, jadi tidak disimpan.",
  EXPIRED: "Permainan ini sudah terlalu lama untuk disimpan. Main lagi, yuk!",
  USED: "Skor dari permainan ini sudah disimpan akun lain.",
  OUTDATED: "Game sudah diperbarui sejak permainan ini dimulai, jadi skornya tidak bisa diperiksa. Muat ulang halaman, lalu main lagi.",
} as const;
export type SubmitFailure = keyof typeof failures;
function fail(code: SubmitFailure) { return { ok: false as const, code, message: failures[code] }; }

/** Retrying an accepted run returns its standing, even after expiry or a change of engine. */
async function standing(db: Tx, run: Pick<typeof gameRuns.$inferSelect, "ownerId" | "score" | "week" | "submittedAt">) {
  const placeIn = async (key: string) => {
    const best = await bestOf(db, run.ownerId, key);
    if (!best) return { best: 0, rank: null, improved: false };
    return { best: best.score, rank: best.hidden ? null : await rankOf(db, key, best.score), improved: best.achievedAt === run.submittedAt };
  };
  return { ok: true as const, score: run.score, week: { key: run.week, ...await placeIn(run.week) }, all: await placeIn("all") };
}

export const issueRun = mutation({
  args: t.Object({ engine: t.Optional(t.Number()) }),
  handler: async (ctx, { engine }) => {
    if ((engine ?? 1) !== ENGINE_VERSION) return engine === undefined ? null : { outdated: true as const };
    const seed = crypto.getRandomValues(new Uint32Array(1))[0], issuedAt = Date.now();
    const token = signToken({ v: 2, engine: ENGINE_VERSION, seed, issuedAt, nonce: newNonce() }, ctx.config.betterAuthSecret);
    return token ? { token, seed, issuedAt } : null;
  },
});

/** Replay before saving. Nonce, weekly and all-time bests and counts share one serializable transaction. */
export const submitRun = mutation({
  args: t.Object({ token: t.String(), inputs: t.Union([t.Array(t.Number()), t.String()]), endTick: t.Number(), score: t.Number() }),
  handler: async (ctx, args) => {
    const access = await shownAccess(ctx);
    if (!access?.user.emailVerified) return fail("UNAUTHENTICATED");
    if (!access.active) return fail("DEACTIVATED");
    const { db } = ctx, { user, profile } = access;
    const claim = verifyToken(args.token, ctx.config.betterAuthSecret);
    if (!claim) return fail("INVALID");
    const [used] = await db.select().from(gameRuns).where(eq(gameRuns.nonce, claim.nonce)).orderBy(gameRuns.creationTime).limit(1);
    if (used) return used.ownerId === user.id ? standing(db, used) : fail("USED");
    if (claim.engine !== ENGINE_VERSION) return fail("OUTDATED");

    const { endTick, score } = args;
    if (!Number.isInteger(endTick) || endTick < 1 || endTick > LIMITS.maxTicks || !Number.isSafeInteger(score) || score < 0) return fail("INVALID");
    const now = Date.now(), simMs = endTick / TICK_RATE * 1000;
    if (now < claim.issuedAt + simMs * PACE - PACE_GRACE) return fail("TOO_EARLY");
    if (now > claim.issuedAt + simMs + SUBMIT_WINDOW) return fail("EXPIRED");
    const inputs = typeof args.inputs === "string" ? unpackInputs(args.inputs, LIMITS.maxInputNumbers) : args.inputs;
    const replay = inputs && replayRun(claim.seed, inputs, endTick);
    // A saved run ended on its last tick: a crash, or reaching LIMITS.maxTicks (the finish line). Its length is the
    // replay's, so the time kept with a best is never a number the client chose.
    if (!replay || !replay.ok || !(replay.crashed || replay.finished) || replay.score !== score) return fail("INVALID");

    const run = { ownerId: user.id, nonce: claim.nonce, seed: claim.seed, issuedAt: claim.issuedAt, endTick, score, week: weekKey(claim.issuedAt), submittedAt: now };
    await db.insert(gameRuns).values(run);
    const player = unique(await db.select().from(gamePlayers).where(eq(gamePlayers.ownerId, user.id)).limit(2), "game player");
    const fields = { score, name: shortName(profile?.fullName || user.name), achievedAt: now, hidden: Boolean(player?.hiddenAt), endTick: replay.tick };
    for (const key of [run.week, "all"]) {
      const best = await bestOf(db, user.id, key);
      if (!best) await db.insert(gameBests).values({ ownerId: user.id, period: key, ...fields });
      else if (score > best.score) await db.update(gameBests).set(fields).where(eq(gameBests.id, best.id));
      const stats = await statsOf(db, key);
      if (stats) await db.update(gameStats).set({ players: stats.players + (best ? 0 : 1), runs: stats.runs + 1 }).where(eq(gameStats.id, stats.id));
      else await db.insert(gameStats).values({ period: key, players: 1, runs: 1 });
    }
    await notifyBoard(db);
    return standing(db, run);
  },
});
