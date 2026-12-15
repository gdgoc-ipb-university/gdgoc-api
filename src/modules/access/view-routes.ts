import { Elysia } from "elysia";
import { type RouteDeps, serve } from "../../routes";
import { current, start, stop } from "./view-lifecycle";
import { target, targets, roles } from "./view-picker";

export const viewAsRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/viewAs" })
  .post("/start", serve(deps, start), { body: start.args, detail: { tags: ["Access"] } })
  .post("/current", serve(deps, current), { body: current.args, detail: { tags: ["Access"] } })
  .post("/stop", serve(deps, stop), { body: stop.args, detail: { tags: ["Access"] } })
  .post("/target", serve(deps, target), { body: target.args, detail: { tags: ["Access"] } })
  .post("/targets", serve(deps, targets), { body: targets.args, detail: { tags: ["Access"] } })
  .post("/roles", serve(deps, roles), { body: roles.args, detail: { tags: ["Access"] } });
