import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { sql } from "drizzle-orm";
import { type TestDatabase, testDatabase } from "../../../test/db";
import { leaguePaymentLog } from "./league";

let t: TestDatabase;
beforeAll(async () => {
  t = await testDatabase();
});
afterAll(() => t.drop());

describe("the payment log", () => {
  it("takes a webhook outcome of the outcome union plus 'duplicate', and nothing else", async () => {
    await t.db.insert(leaguePaymentLog).values({
      season: "2026", kind: "webhook", at: 0, actor: "ngonlenin", source: "webhook", webhookOutcome: "duplicate", rebuilt: false,
    });
    const bad = sql`insert into league_payment_log (id, creation_time, season, kind, at, actor, source, rebuilt, webhook_outcome)
      values ('x', 0, '2026', 'webhook', 0, 'ngonlenin', 'webhook', false, 'replayed')`;
    // execute() is lazy: Promise.resolve runs it.
    await expect(Promise.resolve(t.db.execute(bad))).rejects.toMatchObject({
      cause: { constraint: "league_payment_log_webhook_outcome_values" },
    });
  });
});
