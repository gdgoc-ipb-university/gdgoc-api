import { Elysia } from "elysia";
import { type RouteDeps, serve } from "../../routes";
import { create, join, invite, maintenance, opensEarly, saveProfile, teamsRegistered } from "./teams";
import { teams, summary, exportTeams } from "./staff";
import { mine } from "./mine";
import { leave, handOver, removeMember, rotateInvite, rename, changeTrack } from "./manage";
import { register } from "./registration";
import { importRegistrations } from "./import";

const detail = { tags: ["Tech League"] };
export const leagueRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/league" })
  .post("/create", serve(deps, create), { body: create.args, detail })
  .post("/join", serve(deps, join), { body: join.args, detail })
  .post("/invite", serve(deps, invite), { body: invite.args, detail })
  .post("/maintenance", serve(deps, maintenance), { body: maintenance.args, detail })
  .post("/opensEarly", serve(deps, opensEarly), { body: opensEarly.args, detail })
  .post("/saveProfile", serve(deps, saveProfile), { body: saveProfile.args, detail })
  .post("/teamsRegistered", serve(deps, teamsRegistered), { body: teamsRegistered.args, detail })
  .post("/mine", serve(deps, mine), { body: mine.args, detail })
  .post("/leave", serve(deps, leave), { body: leave.args, detail })
  .post("/handOver", serve(deps, handOver), { body: handOver.args, detail })
  .post("/removeMember", serve(deps, removeMember), { body: removeMember.args, detail })
  .post("/rotateInvite", serve(deps, rotateInvite), { body: rotateInvite.args, detail })
  .post("/rename", serve(deps, rename), { body: rename.args, detail })
  .post("/changeTrack", serve(deps, changeTrack), { body: changeTrack.args, detail })
  .post("/register", serve(deps, register), { body: register.args, detail })
  .post("/importRegistrations", serve(deps, importRegistrations), { body: importRegistrations.args, detail });

export const staffRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/leagueStaff" })
  .post("/teams", serve(deps, teams), { body: teams.args, detail })
  .post("/summary", serve(deps, summary), { body: summary.args, detail })
  .post("/exportTeams", serve(deps, exportTeams), { body: exportTeams.args, detail });
