import { Elysia } from "elysia";
import { type RouteDeps, serve } from "../../routes";
import { board, leaderboard } from "./leaderboard";
import { setHidden } from "./moderation";
import { issueRun, submitRun } from "./scores";

const detail = { tags: ["Bogor Run"] };
export const bogorRunRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/bogorRun" })
  .post("/issueRun", serve(deps, issueRun), { body: issueRun.args, detail })
  .post("/submitRun", serve(deps, submitRun), { body: submitRun.args, detail })
  .post("/leaderboard", serve(deps, leaderboard), { body: leaderboard.args, detail })
  .post("/board", serve(deps, board), { body: board.args, detail })
  .post("/setHidden", serve(deps, setHidden), { body: setHidden.args, detail });
