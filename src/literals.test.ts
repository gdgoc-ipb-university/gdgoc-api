import { expect, it } from "bun:test";
import { Elysia, type Static, t } from "elysia";
import { literals } from "./literals";

const states = ["open", "closed"] as const;
const body = t.Object({ state: literals(states), minutes: t.Optional(literals([15, 30] as const)) });
// Typecheck fails if the static type falls back to `never`.
const valid: Static<typeof body> = { state: "open", minutes: 30 };

it("takes only the listed values in a route", async () => {
  const app = new Elysia().post("/", ({ body }) => body, { body });
  const post = (sent: unknown) => app.handle(new Request("http://localhost/", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(sent) }));
  expect(await (await post(valid)).json()).toEqual(valid);
  for (const sent of [{ state: "other" }, { state: "open", minutes: 45 }, {}]) expect((await post(sent)).status).toBe(422);
});
