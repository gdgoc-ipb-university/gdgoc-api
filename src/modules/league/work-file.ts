import { and, eq } from "drizzle-orm";
import { storedFileName, type FileFormat } from "../../../packages/shared/src/lib/league-submission";
import { leagueTeams, leagueUploads } from "../../db/schema/league";
import { ApiError, type MutationCtx } from "../../functions";
import type { AccountAccess } from "../access/permissions";
import { teamOf } from "./file-context";
import type { OpenFile } from "./file-open";

export async function workFile(ctx: MutationCtx, caller: AccountAccess, id: string, viewing: boolean): Promise<OpenFile> {
  const [file] = await ctx.db.select({
    teamId: leagueTeams.id, season: leagueTeams.season, code: leagueTeams.code, track: leagueTeams.track,
    teamName: leagueTeams.name, captainId: leagueTeams.captainId, key: leagueUploads.key,
    name: leagueUploads.name, field: leagueUploads.field, format: leagueUploads.format,
  }).from(leagueUploads).innerJoin(leagueTeams, eq(leagueUploads.teamId, leagueTeams.id))
    .where(and(eq(leagueUploads.id, id), eq(leagueUploads.status, "stored")));
  const own = file && await teamOf(ctx, caller.user.id, file.season) === file.teamId;
  if (!file || (!own && !caller.permissions.has("league.view"))) {
    throw new ApiError("NOT_FOUND", "Berkas ini tidak ditemukan.", 404);
  }
  return {
    key: file.key, code: file.code,
    name: own ? file.name : storedFileName(file.code, file.track, file.field, file.format as FileFormat),
    audit: !own || viewing ? { change: "leagueFileDownload", targetId: file.captainId ?? "", from: file.teamName } : null,
  };
}
