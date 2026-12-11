import { Elysia, t } from "elysia";
import { query } from "../functions";
import { type RouteDeps, serve } from "../routes";

// convex/auth.ts's queries. `viewer` moves with access (#6), since it answers who a view-as session shows.

/** Whether Google sign-in is set up, so the sign-in pages can say so instead of failing. */
export const configuration = query({
  args: t.Object({}),
  handler: async ({ config }) => ({ googleEnabled: Boolean(config.google) }),
});

export const authFunctionRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/auth" })
  .post("/configuration", serve(deps, configuration), { body: configuration.args, detail: { tags: ["Auth"] } });
