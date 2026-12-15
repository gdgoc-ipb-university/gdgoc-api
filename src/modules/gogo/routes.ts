import { Elysia } from "elysia";
import { type RouteDeps, serve } from "../../routes";
import { channels, saveChannel, resetChannels, activity } from "./channels";
import { auditLog } from "./audit";
import { teachers, teacherCandidates, allowTeacher, removeTeacher } from "./teachers";
import { overview, facts, addFact, editFact, pinFact, removeFact } from "./facts";

export const gogoRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/gogo" })
  .post("/overview", serve(deps, overview), { body: overview.args, detail: { tags: ["Gogo"] } })
  .post("/facts", serve(deps, facts), { body: facts.args, detail: { tags: ["Gogo"] } })
  .post("/addFact", serve(deps, addFact), { body: addFact.args, detail: { tags: ["Gogo"] } })
  .post("/editFact", serve(deps, editFact), { body: editFact.args, detail: { tags: ["Gogo"] } })
  .post("/pinFact", serve(deps, pinFact), { body: pinFact.args, detail: { tags: ["Gogo"] } })
  .post("/removeFact", serve(deps, removeFact), { body: removeFact.args, detail: { tags: ["Gogo"] } })
  .post("/channels", serve(deps, channels), { body: channels.args, detail: { tags: ["Gogo"] } })
  .post("/saveChannel", serve(deps, saveChannel), { body: saveChannel.args, detail: { tags: ["Gogo"] } })
  .post("/resetChannels", serve(deps, resetChannels), { body: resetChannels.args, detail: { tags: ["Gogo"] } })
  .post("/activity", serve(deps, activity), { body: activity.args, detail: { tags: ["Gogo"] } })
  .post("/auditLog", serve(deps, auditLog), { body: auditLog.args, detail: { tags: ["Gogo"] } })
  .post("/teachers", serve(deps, teachers), { body: teachers.args, detail: { tags: ["Gogo"] } })
  .post("/teacherCandidates", serve(deps, teacherCandidates), { body: teacherCandidates.args, detail: { tags: ["Gogo"] } })
  .post("/allowTeacher", serve(deps, allowTeacher), { body: allowTeacher.args, detail: { tags: ["Gogo"] } })
  .post("/removeTeacher", serve(deps, removeTeacher), { body: removeTeacher.args, detail: { tags: ["Gogo"] } });
