import { afterEach, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { techLeagueFees } from "../../../packages/shared/src/lib/tech-league";
import { leaguePayments } from "../../db/schema";
import { pay, create as createPayment } from "./charge";
import { gateways, type Test } from "./gateway.testing";
import { mine } from "./mine";
import { register } from "./registration";
import { create, join } from "./teams";
import { account } from "./teams.testing";

export const wave = techLeagueFees.waves[1], regularPrice = wave.price;
export const refused = (code: string) => ({ code });

// Run each queued claim once. A scheduled merchant retry waits for the next call.
const seen = new WeakMap<Test, number>();
export async function runDue(t: Test) {
  const jobs = await t.sent("leaguePayments.create");
  for (const data of jobs.slice(seen.get(t) ?? 0)) {
    const { paymentId, tries } = data;
    if (typeof paymentId !== "string") throw new Error("missing payment id");
    await t.action(createPayment, { paymentId, ...(typeof tries === "number" ? { tries } : {}) });
  }
  seen.set(t, jobs.length);
}

export function paymentTests() {
  const setup = gateways();
  beforeEach(() => { wave.price = 150000; });
  afterEach(() => { wave.price = regularPrice; });

  async function world(env: Record<string, string> = {}, merchant = false) {
    const t = await setup(env, merchant);
    const { ngonlenin } = t;
    const captain = await account(t, "kapten@example.com");
    const member = await account(t, "anggota@example.com");
    const teamId = await captain.mutation(create, { name: "Tim Hujan", track: "software" });
    const status = await captain.query(mine, {});
    await member.mutation(join, { code: status.eligible && status.team?.inviteCode || "" });
    await captain.mutation(register, { accepted: true });
    const attempts = () => t.run((db) => db.select().from(leaguePayments).where(eq(leaguePayments.teamId, teamId)).orderBy(leaguePayments.createdAt, leaguePayments.creationTime));
    return { t, ngonlenin, captain, member, teamId, attempts };
  }

  async function pending() {
    const result = await world();
    await result.captain.mutation(pay, { method: "qris" });
    await runDue(result.t);
    const [row] = await result.attempts();
    return { ...result, id: row.paymentTransactionId!, row };
  }

  return { world, pending, setup };
}
