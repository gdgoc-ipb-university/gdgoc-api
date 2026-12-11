import { Elysia } from "elysia";
import { type RouteDeps, serve } from "../../routes";
import { documentDownload, uploadDownload, withdrawalDownload } from "./downloads";

import { request, confirm } from "./uploads";
export const downloadRoutes = (deps: RouteDeps) => new Elysia()
  .post("/leagueUploads/request", serve(deps, request), { body: request.args, detail: { tags: ["League"] } })
  .post("/leagueUploads/confirm", serve(deps, confirm), { body: confirm.args, detail: { tags: ["League"] } })
  .post("/leagueUploads/download", serve(deps, uploadDownload), { body: uploadDownload.args, detail: { tags: ["League"] } })
  .post("/leagueDocuments/download", serve(deps, documentDownload), { body: documentDownload.args, detail: { tags: ["League"] } })
  .post("/leagueWithdrawals/download", serve(deps, withdrawalDownload), { body: withdrawalDownload.args, detail: { tags: ["League"] } });
