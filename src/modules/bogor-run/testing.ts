import { setSystemTime } from "bun:test";
import { ENGINE_VERSION, TICK_RATE, applyInput, autopilot, scoreOf, startRun, step } from "../../../packages/shared/src/lib/bogor-run/engine";
import type { ApiTest as Test } from "../../../test/api";
import { authUser } from "../../db/schema/auth";
import { memberProfiles } from "../../db/schema/members";
import { issueRun, submitRun } from "./scores";
import { signToken } from "./token";

export const SECRET = "test-secret-for-signed-bogor-run-tickets";
export const T0 = Date.UTC(2026, 8, 30, 3); // Wednesday 30 Sep 2026, 10:00 WIB.
type Played = { inputs: number[]; endTick: number; score: number };
type Issued = { token: string; seed: number; issuedAt: number };

export async function account(t: Test, email: string, { name = "Teman Main", profile = true, verified = true } = {}) {
  const id = crypto.randomUUID();
  await t.run(async (db) => {
    await db.insert(authUser).values({ id, name, email, emailVerified: verified, createdAt: new Date(), updatedAt: new Date() });
    if (profile) await db.insert(memberProfiles).values({
      ownerId: id, fullName: name, campus: "IPB University", studyProgram: "Ilmu Komputer", nextStep: 4, revision: 4, updatedAt: Date.now(), completedAt: Date.now(),
    });
  });
  return Object.assign(t.withIdentity({ subject: id, email }), { id, email });
}

/** Plays `seed` with the demo autopilot for `autoSeconds`, then lets the dino run into whatever comes next (or to the finish line). */
export function play(seed: number, autoSeconds = 0): Played {
  const run = startRun(seed), inputs: number[] = [];
  while (run.phase === "running") {
    if (run.tick < autoSeconds * TICK_RATE) for (const code of autopilot(run)) if (applyInput(run, code)) inputs.push(run.tick, code);
    step(run);
  }
  return { inputs, endTick: run.tick, score: scoreOf(run) };
}
export const simMs = (played: Played) => played.endTick / TICK_RATE * 1000;
export async function issue(t: Test, at = Date.now()) {
  setSystemTime(at);
  const ticket = await t.mutation(issueRun, { engine: ENGINE_VERSION });
  if (!ticket || "outdated" in ticket) throw new Error("no ticket");
  return ticket;
}
export async function tokenFor(seed: number, issuedAt = Date.now()) {
  return { token: signToken({ v: 2, engine: ENGINE_VERSION, seed, issuedAt, nonce: crypto.randomUUID().replaceAll("-", "") }, SECRET)!, seed, issuedAt };
}
/** Submits after exactly the real time the run needed, plus `lag`. */
export async function submit(user: Pick<Test, "mutation">, issued: Issued, played: Played, { lag = 2000, ...override }: { lag?: number; inputs?: number[] | string; endTick?: number; score?: number } = {}) {
  setSystemTime(Math.floor(issued.issuedAt + simMs(played) + lag));
  return user.mutation(submitRun, { token: issued.token, inputs: played.inputs, endTick: played.endTick, score: played.score, ...override });
}
