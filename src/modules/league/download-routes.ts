import { Elysia } from "elysia";
import { type RouteDeps, serve } from "../../routes";
import { documentDownload, uploadDownload, withdrawalDownload } from "./downloads";

import { request, confirm } from "./uploads";
import { current, save, staffSubmissions } from "./submissions";
import * as documents from "./documents";
export const downloadRoutes = (deps: RouteDeps) => new Elysia()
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
