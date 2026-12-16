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
  const { sent, overdue } = await write(db, async (tx) => {
    const [row] = await tx.execute(sql`
      with checking as (
        select id, checked_at from league_uploads
        where status = 'pending' and checked_at is not null and key like 'league/verified/%'
      )
      select count(*) filter (where checked_at < ${Date.now() - minutes * 60_000})::int as overdue,
        array(select c.id from checking c where not exists (
          select from pgboss.job j where j.name = 'leagueUploads.verify'
            and j.state in ('created','active','retry') and j.data->>'uploadId' = c.id
        ) order by c.checked_at, c.id limit 500) as missing
      from checking`) as { overdue: number; missing: string[] }[];
    signal.throwIfAborted();
    const jobs = row.missing.map((uploadId) => ({ data: { uploadId, trigger: "job" } }));
    if (jobs.length) await boss.insert("leagueUploads.verify", jobs, { db: fromDrizzle(tx, sql) });
    return { sent: jobs.length, overdue: row.overdue };
  });
  if (overdue) await alert("leagueUploads.reconcile", new Error(`${overdue} file checks older than ${minutes} min; ${sent} missing jobs requeued`), 0);
  return { sent, overdue };
};
