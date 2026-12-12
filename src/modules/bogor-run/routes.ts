import { Elysia } from "elysia";
import { type RouteDeps, serve } from "../../routes";
import { issueRun, submitRun } from "./scores";

const detail = { tags: ["Bogor Run"] };
export const bogorRunRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/bogorRun" })
  .post("/issueRun", serve(deps, issueRun), { body: issueRun.args, detail })
  .post("/submitRun", serve(deps, submitRun), { body: submitRun.args, detail });
