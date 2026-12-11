import { Elysia } from "elysia";
import { type RouteDeps, serve } from "../../routes";
import { documentDownload, uploadDownload, withdrawalDownload } from "./downloads";

export const downloadRoutes = (deps: RouteDeps) => new Elysia()
  .post("/leagueUploads/download", serve(deps, uploadDownload), { body: uploadDownload.args, detail: { tags: ["League"] } })
  .post("/leagueDocuments/download", serve(deps, documentDownload), { body: documentDownload.args, detail: { tags: ["League"] } })
  .post("/leagueWithdrawals/download", serve(deps, withdrawalDownload), { body: withdrawalDownload.args, detail: { tags: ["League"] } });
