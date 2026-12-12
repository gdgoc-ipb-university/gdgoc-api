import { Elysia, t } from "elysia";
import { teams, events, timeline } from "./payment-reads";
import { pay, current, banks } from "./charge";
import { staffPayments, exportAttempts, markPaid, extendPayBy, payByExtendable, extendPayByAll, exportPayments } from "./payment-staff";
import { mutation } from "../../functions";
import { type RouteDeps, serve } from "../../routes";

/** The payment countdown samples server time on demand. Like Convex, this is a guarded mutation, not a cached query. */
export const clock = mutation({ args: t.Object({}), handler: async () => Date.now() });

export const paymentRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/leaguePayments" })
  .post("/pay", serve(deps, pay), { body: pay.args, detail: { tags: ["League"] } })
  .post("/current", serve(deps, current), { body: current.args, detail: { tags: ["League"] } })
  .post("/banks", serve(deps, banks), { body: banks.args, detail: { tags: ["League"] } })
  .post("/staffPayments", serve(deps, staffPayments), { body: staffPayments.args, detail: { tags: ["League"] } })
  .post("/exportAttempts", serve(deps, exportAttempts), { body: exportAttempts.args, detail: { tags: ["League"] } })
  .post("/markPaid", serve(deps, markPaid), { body: markPaid.args, detail: { tags: ["League"] } })
  .post("/extendPayBy", serve(deps, extendPayBy), { body: extendPayBy.args, detail: { tags: ["League"] } })
  .post("/payByExtendable", serve(deps, payByExtendable), { body: payByExtendable.args, detail: { tags: ["League"] } })
  .post("/extendPayByAll", serve(deps, extendPayByAll), { body: extendPayByAll.args, detail: { tags: ["League"] } })
  .post("/exportPayments", serve(deps, exportPayments), { body: exportPayments.args, detail: { tags: ["League"] } })
  .post("/clock", serve(deps, clock), { body: clock.args, detail: { tags: ["League"] },
    beforeHandle: ({ set }) => { set.headers["cache-control"] = "no-store"; },
  });

export const logRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/leaguePaymentLog" })
  .post("/teams", serve(deps, teams), { body: teams.args, detail: { tags: ["League"] } })
  .post("/events", serve(deps, events), { body: events.args, detail: { tags: ["League"] } })
  .post("/timeline", serve(deps, timeline), { body: timeline.args, detail: { tags: ["League"] } });
