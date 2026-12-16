import { sql } from "drizzle-orm";
import { fromDrizzle } from "pg-boss";
import { write } from "../../db/write";
import { jobAlerts } from "../../jobs/alerts";
import type { JobHandler } from "../../jobs/handlers";

// The snapshot, not a retained job row, is the durable record of work. pg-boss moves abandoned
// active jobs to retry or failed on expiry. Never race its own retries, including delayed ones.
export const reconcileUploads: JobHandler = async ({ db, boss, config, alert = jobAlerts(db, config), signal }) => {
  if (!boss) throw Error("Verification requires the worker queue");
  const minutes = config.leagueVerificationAlertMinutes;
  const cutoff = Date.now() - minutes * 60_000;
  const { sent, slowFiles, slowForms } = await write(db, async (tx) => {
    const [row] = await tx.execute(sql`
      with checking as (
        select id, checked_at from league_uploads
        where status = 'pending' and checked_at is not null and key like 'league/verified/%'
      ), ready as (
        select t.id, (t.handoff->>'submittedAt')::float8 as submitted_at from league_teams t
        where t.handoff is not null and t.handoff->>'error' is null
          and not exists (
            select from jsonb_array_elements(t.handoff->'files') f
            join checking c on c.id = f->>'uploadId'
          )
      )
      select count(*) filter (where checked_at < ${cutoff})::int as files,
        (select count(*)::int from ready where submitted_at < ${cutoff}) as forms,
        array(select r.id from ready r where not exists (
          select from pgboss.job j where j.name = 'leagueSubmissions.finish'
            and j.state in ('created','active','retry') and j.data->>'teamId' = r.id
        ) order by r.submitted_at, r.id limit 500) as teams,
        array(select c.id from checking c where not exists (
          select from pgboss.job j where j.name = 'leagueUploads.verify'
            and j.state in ('created','active','retry') and j.data->>'uploadId' = c.id
        ) order by c.checked_at, c.id limit 500) as missing
      from checking`) as { files: number; forms: number; missing: string[]; teams: string[] }[];
    signal.throwIfAborted();
    const options = { db: fromDrizzle(tx, sql) };
    if (row.missing.length) await boss.insert("leagueUploads.verify", row.missing.map((uploadId) => ({ data: { uploadId, trigger: "job" } })), options);
    if (row.teams.length) await boss.insert("leagueSubmissions.finish", row.teams.map((teamId) => ({ data: { teamId, trigger: "job" } })), options);
    return { sent: row.missing.length + row.teams.length, slowFiles: row.files, slowForms: row.forms };
  });
  const overdue = slowFiles + slowForms;
  if (overdue) await alert("leagueUploads.reconcile", new Error(`${slowFiles} file checks older than ${minutes} min; ${slowForms} overdue hand-ins; ${sent} missing jobs requeued`), 0);
  return { sent, overdue };
};
