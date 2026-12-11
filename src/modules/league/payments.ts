import { Elysia, t } from "elysia";
import { mutation } from "../../functions";
import { type RouteDeps, serve } from "../../routes";

/** The payment countdown samples server time on demand. Like Convex, this is a guarded mutation, not a cached query. */
export const clock = mutation({ args: t.Object({}), handler: async () => Date.now() });

export const paymentRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/leaguePayments" })
  .post("/clock", serve(deps, clock), { body: clock.args, detail: { tags: ["League"] },
    beforeHandle: ({ set }) => { set.headers["cache-control"] = "no-store"; },
  });
