import { Elysia } from "elysia";
import { type RouteDeps, serve } from "../../routes";
import { exportMembers, members, stats, viewer } from "./members";

export const dashboardRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/dashboard" })
  .post("/viewer", serve(deps, viewer), { body: viewer.args, detail: { tags: ["Dashboard"] } })
  .post("/members", serve(deps, members), { body: members.args, detail: { tags: ["Dashboard"] } })
  .post("/exportMembers", serve(deps, exportMembers), { body: exportMembers.args, detail: { tags: ["Dashboard"] } })
  .post("/stats", serve(deps, stats), { body: stats.args, detail: { tags: ["Dashboard"] } });
