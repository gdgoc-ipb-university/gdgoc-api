import { Elysia } from "elysia";
import { type RouteDeps, serve } from "../../routes";
import { documentDownload, uploadDownload, withdrawalDownload } from "./downloads";

import { request, confirm } from "./uploads";
import { current, save, staffSubmissions } from "./submissions";
import * as documents from "./documents";
import * as review from "./review";
import * as withdrawals from "./withdrawals";
import * as decisions from "./decisions";
export const downloadRoutes = (deps: RouteDeps) => new Elysia()
  .post("/leagueWithdrawals/staffList", serve(deps, decisions.staffList), { body: decisions.staffList.args, detail: { tags: ["League"] } })
  .post("/leagueWithdrawals/decide", serve(deps, decisions.decide), { body: decisions.decide.args, detail: { tags: ["League"] } })
  .post("/leagueWithdrawals/current", serve(deps, withdrawals.current), { body: withdrawals.current.args, detail: { tags: ["League"] } })
  .post("/leagueWithdrawals/request", serve(deps, withdrawals.request), { body: withdrawals.request.args, detail: { tags: ["League"] } })
  .post("/leagueWithdrawals/confirm", serve(deps, withdrawals.confirm), { body: withdrawals.confirm.args, detail: { tags: ["League"] } })
  .post("/leagueWithdrawals/cancel", serve(deps, withdrawals.cancel), { body: withdrawals.cancel.args, detail: { tags: ["League"] } })
  .post("/leagueDocuments/reviewTeams", serve(deps, review.reviewTeams), { body: review.reviewTeams.args, detail: { tags: ["League"] } })
  .post("/leagueDocuments/reviewTeam", serve(deps, review.reviewTeam), { body: review.reviewTeam.args, detail: { tags: ["League"] } })
  .post("/leagueDocuments/decide", serve(deps, review.decide), { body: review.decide.args, detail: { tags: ["League"] } })
  .post("/leagueDocuments/acceptMember", serve(deps, review.acceptMember), { body: review.acceptMember.args, detail: { tags: ["League"] } })
  .post("/leagueDocuments/current", serve(deps, documents.current), { body: documents.current.args, detail: { tags: ["League"] } })
  .post("/leagueDocuments/request", serve(deps, documents.request), { body: documents.request.args, detail: { tags: ["League"] } })
  .post("/leagueDocuments/confirm", serve(deps, documents.confirm), { body: documents.confirm.args, detail: { tags: ["League"] } })
  .post("/leagueDocuments/remove", serve(deps, documents.remove), { body: documents.remove.args, detail: { tags: ["League"] } })
  .post("/leagueSubmissions/current", serve(deps, current), { body: current.args, detail: { tags: ["League"] } })
  .post("/leagueSubmissions/save", serve(deps, save), { body: save.args, detail: { tags: ["League"] } })
  .post("/leagueSubmissions/staffSubmissions", serve(deps, staffSubmissions), { body: staffSubmissions.args, detail: { tags: ["League"] } })
  .post("/leagueUploads/request", serve(deps, request), { body: request.args, detail: { tags: ["League"] } })
  .post("/leagueUploads/confirm", serve(deps, confirm), { body: confirm.args, detail: { tags: ["League"] } })
  .post("/leagueUploads/download", serve(deps, uploadDownload), { body: uploadDownload.args, detail: { tags: ["League"] } })
  .post("/leagueDocuments/download", serve(deps, documentDownload), { body: documentDownload.args, detail: { tags: ["League"] } })
  .post("/leagueWithdrawals/download", serve(deps, withdrawalDownload), { body: withdrawalDownload.args, detail: { tags: ["League"] } });
