import { createPaymentJob } from "../modules/league/charge";
import { poll } from "../modules/league/ngonlenin";
import { type FunctionDeps, runAction, runMutation } from "../functions";
import { expireAllDueViews } from "../modules/access/view-end";
import { daily, embedMissing } from "../modules/gogo/memory";
import { purge } from "../modules/gogo/purge";
import { pruneAllRuns } from "../modules/bogor-run/prune";
import { purgeFiles, runUploadCleanup } from "../modules/programs/assignment-jobs";
import { rebuildBoard } from "../modules/programs/flags";
import { rebuild as rebuildMemberCounts } from "../modules/members/counts";
import { purgeDocuments } from "../modules/league/documents";
import { verifyUpload } from "../modules/league/uploads";
import { reconcileUploads } from "../modules/league/reconcile-uploads";
import { settleHandoff } from "../modules/league/submissions";
import type { JobAlert } from "./alerts";
import { reconcile } from "../modules/discord/reconcile";
import { removeRoles } from "../modules/discord/removal";
import { sync, syncOwner } from "../modules/discord/sync";
import { join } from "../modules/discord/join";
import { purgePhotos } from "../modules/members/photos";
import type { JobName } from "./queues";

/**
 * What a job gets: the database, configuration and job queue (to send a continuation), a signal that fires when the
 * worker stops, and the data it was sent with (`{}` from a schedule).
 */
export type JobCtx = FunctionDeps & { signal: AbortSignal; jobId?: string; alert?: JobAlert };
export type JobHandler = (ctx: JobCtx, data: Record<string, unknown>) => Promise<unknown>;

/** Each module registers its crons' and jobs' handlers here when it ports them; schedule.ts names each cron's owner. */
export const jobHandlers: Partial<Record<JobName, JobHandler>> = {
  "gogo.purge": (ctx) => runMutation(ctx, null, purge, {}),
  "gogoMemory.daily": (ctx) => daily(ctx),
  "gogoMemory.embedMissing": embedMissing,
  "viewAs.expireDue": expireAllDueViews,
  "bogorRun.pruneRuns": pruneAllRuns,
  "memberCounts.rebuild": (ctx) => runMutation(ctx, null, rebuildMemberCounts, {}),
  "leaguePayments.create": createPaymentJob,
  "ngonlenin.poll": (ctx) => runAction(ctx, null, poll, {}),
  "leagueDocuments.purge": purgeDocuments,
  "leagueUploads.verify": verifyUpload,
  "leagueUploads.reconcile": reconcileUploads,
  "leagueSubmissions.finish": async (ctx, { teamId }) => {
    if (typeof teamId !== "string") throw Error("Missing hand-in team");
    return runMutation(ctx, null, settleHandoff, { teamId });
  },
  "assignments.purgeFiles": purgeFiles,
  "assignments.cleanupUploads": runUploadCleanup,
  "flags.rebuildBoard": (ctx) => runMutation(ctx, null, rebuildBoard, {}),
  "discord.join": join,
  "discordRoles.syncOwner": syncOwner,
  "discordRoles.sync": sync,
  "discordRoles.reconcile": reconcile,
  "discordRoles.removeRoles": removeRoles,
  "photos.purge": purgePhotos,
};

/** The crons or one-off jobs in `list` without a handler, which the gate (`bun tools/crons.ts check`) refuses. */
export function missingHandlers<Spec extends { name: JobName }>(list: readonly Spec[], handlers = jobHandlers) {
  return list.filter((spec) => !handlers[spec.name]);
}
