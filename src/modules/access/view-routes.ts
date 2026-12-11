import { Elysia } from "elysia";
import { type RouteDeps, serve } from "../../routes";
import { target, targets, roles } from "./view-picker";

export const viewAsRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/viewAs" })
  .post("/target", serve(deps, target), { body: target.args, detail: { tags: ["Access"] } })
  .post("/targets", serve(deps, targets), { body: targets.args, detail: { tags: ["Access"] } })
  .post("/roles", serve(deps, roles), { body: roles.args, detail: { tags: ["Access"] } });
