import { and, eq, inArray } from "drizzle-orm";
import { leagueWithdrawals as kinds, withdrawalFileName } from "../../../packages/shared/src/lib/league-withdrawal";
import { leagueTeams, leagueWithdrawals as requests } from "../../db/schema/league";
import { ApiError, type MutationCtx } from "../../functions";
import type { AccountAccess } from "../access/permissions";
import { profileName } from "./file-context";
import type { OpenFile } from "./file-open";

export async function withdrawalFile(ctx: MutationCtx, caller: AccountAccess, id: string, viewing: boolean): Promise<OpenFile> {
  const [row] = await ctx.db.select({
    key: requests.key, name: requests.name, kind: requests.kind, ownerId: requests.ownerId, targetId: requests.targetId,
    teamName: leagueTeams.name, code: leagueTeams.code,
  }).from(requests).innerJoin(leagueTeams, eq(leagueTeams.id, requests.teamId))
    .where(and(eq(requests.id, id), inArray(requests.state, ["waiting", "refused", "confirmed"])));

  const own = row?.ownerId === caller.user.id;
  if (!row || (!own && !caller.permissions.has("league.withdrawals.review"))) {
    throw new ApiError("NOT_FOUND", "Pengajuan ini tidak ditemukan.", 404);
  }
  if (own && !viewing) return { key: row.key, code: row.code, name: row.name, audit: null };

  // On a removal the captain owns the statement, but the audit and staff filename identify the member leaving.
  const targetId = (row.kind === "removal" ? row.targetId : null) ?? row.ownerId;
  const owner = await profileName(ctx, row.ownerId);
  const removed = row.kind === "removal" ? await profileName(ctx, row.targetId ?? "") : null;
  const name = own ? row.name : withdrawalFileName(row.code, row.kind, targetId === row.ownerId ? owner : removed!);
  const from = row.kind === "removal" ? `Pengeluaran anggota · ${removed} oleh kapten ${owner}, tim “${row.teamName}”`
    : `Pengunduran diri ${kinds[row.kind].who} · ${owner}, tim “${row.teamName}”`;
  return { key: row.key, code: row.code, name, audit: { change: "leagueWithdrawalDownload", targetId, from } };
}
