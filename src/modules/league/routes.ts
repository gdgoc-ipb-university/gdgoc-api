import { Elysia } from "elysia";
import { type RouteDeps, serve } from "../../routes";
import { create, join, invite, maintenance, opensEarly, saveProfile, teamsRegistered } from "./teams";
import { mine } from "./mine";

const detail = { tags: ["Tech League"] };
export const leagueRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/league" })
  .post("/create", serve(deps, create), { body: create.args, detail })
  .post("/join", serve(deps, join), { body: join.args, detail })
  .post("/invite", serve(deps, invite), { body: invite.args, detail })
  .post("/maintenance", serve(deps, maintenance), { body: maintenance.args, detail })
  .post("/opensEarly", serve(deps, opensEarly), { body: opensEarly.args, detail })
  .post("/saveProfile", serve(deps, saveProfile), { body: saveProfile.args, detail })
  .post("/teamsRegistered", serve(deps, teamsRegistered), { body: teamsRegistered.args, detail })
  .post("/mine", serve(deps, mine), { body: mine.args, detail });
