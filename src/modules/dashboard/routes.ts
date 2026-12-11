import { Elysia } from "elysia";
import { type RouteDeps, serve } from "../../routes";
import { accessLog } from "./access-log";
import { deleteAccount } from "./delete-account";
import { correctProfile, setActive, setMemberType } from "./manage";
import { member } from "./member";
import { exportMembers, members, stats, viewer } from "./members";

export const dashboardRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/dashboard" })
  .post("/viewer", serve(deps, viewer), { body: viewer.args, detail: { tags: ["Dashboard"] } })
  .post("/members", serve(deps, members), { body: members.args, detail: { tags: ["Dashboard"] } })
  .post("/exportMembers", serve(deps, exportMembers), { body: exportMembers.args, detail: { tags: ["Dashboard"] } })
  .post("/stats", serve(deps, stats), { body: stats.args, detail: { tags: ["Dashboard"] } })
  .post("/member", serve(deps, member), { body: member.args, detail: { tags: ["Dashboard"] } })
  .post("/accessLog", serve(deps, accessLog), { body: accessLog.args, detail: { tags: ["Dashboard"] } })
  .post("/setActive", serve(deps, setActive), { body: setActive.args, detail: { tags: ["Dashboard"] } })
  .post("/setMemberType", serve(deps, setMemberType), { body: setMemberType.args, detail: { tags: ["Dashboard"] } })
  .post("/correctProfile", serve(deps, correctProfile), { body: correctProfile.args, detail: { tags: ["Dashboard"] } })
  .post("/deleteAccount", serve(deps, deleteAccount), { body: deleteAccount.args, detail: { tags: ["Dashboard"] } });
