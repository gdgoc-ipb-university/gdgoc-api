import { Elysia } from "elysia";
import { type RouteDeps, serve } from "../../routes";
import { channels, saveChannel, resetChannels, activity } from "./channels";
import { auditLog } from "./audit";
import { teachers, teacherCandidates, allowTeacher, removeTeacher } from "./teachers";
import { dmRecipient, dmRecipients, startDm } from "./dm-start";
import { dmAttachments, dmAudit, dms, dmThread, handBackDm, openDm, readDm, removeDm, replyDm } from "./dm-staff";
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
  .post("/removeTeacher", serve(deps, removeTeacher), { body: removeTeacher.args, detail: { tags: ["Gogo"] } })
  .post("/dms", serve(deps, dms), { body: dms.args, detail: { tags: ["Gogo"] } })
  .post("/openDm", serve(deps, openDm), { body: openDm.args, detail: { tags: ["Gogo"] } })
  .post("/readDm", serve(deps, readDm), { body: readDm.args, detail: { tags: ["Gogo"] } })
  .post("/dmThread", serve(deps, dmThread), { body: dmThread.args, detail: { tags: ["Gogo"] } })
  .post("/dmAttachments", serve(deps, dmAttachments), { body: dmAttachments.args, detail: { tags: ["Gogo"] } })
  .post("/replyDm", serve(deps, replyDm), { body: replyDm.args, detail: { tags: ["Gogo"] } })
  .post("/dmRecipients", serve(deps, dmRecipients), { body: dmRecipients.args, detail: { tags: ["Gogo"] } })
  .post("/dmRecipient", serve(deps, dmRecipient), { body: dmRecipient.args, detail: { tags: ["Gogo"] } })
  .post("/startDm", serve(deps, startDm), { body: startDm.args, detail: { tags: ["Gogo"] } })
  .post("/handBackDm", serve(deps, handBackDm), { body: handBackDm.args, detail: { tags: ["Gogo"] } })
  .post("/removeDm", serve(deps, removeDm), { body: removeDm.args, detail: { tags: ["Gogo"] } })
  .post("/dmAudit", serve(deps, dmAudit), { body: dmAudit.args, detail: { tags: ["Gogo"] } });
