import { expect, it, spyOn } from "bun:test";
import { testConfig } from "../../../test/config";
import { testDatabase } from "../../../test/db";
import { createApp } from "../../app";

it("returns a fresh anonymous server timestamp on either side of a payment deadline", async () => {
  const database = await testDatabase();
  try {
    const config = testConfig(), app = createApp({ db: database.db, config });
    const read = (origin: string) => app.handle(new Request(`${config.siteUrl}/leaguePayments/clock`, {
      method: "POST", headers: { origin, "content-type": "application/json" }, body: "{}",
    }));
    expect((await read("https://other.example.org")).status).toBe(403);
    const deadline = Date.now() + 300_000;
    const now = spyOn(Date, "now");
    try {
      for (const time of [deadline - 1, deadline]) {
        now.mockReturnValue(time);
        const response = await read(config.siteUrl);
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.json()).toBe(time);
      }
    } finally { now.mockRestore(); }
  } finally { await database.drop(); }
});
