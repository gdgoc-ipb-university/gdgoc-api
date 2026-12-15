import { SQL } from "bun";
import { readFileSync, realpathSync } from "node:fs";
import { signedUrlSeconds } from "../../packages/shared/src/lib/league-submission";

// Each league upload, statement or legacy download schedules a purge of its temporary object an hour ahead
// (src/modules/league/objects.ts). Drain runs one early only once nothing can still need the object: no row names it
// except a rejected upload, and every signed PUT or GET for it, plus a minute for the action that signed it, expired.
const temporary = "^league/(incoming|verified|download)/[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$";
const reach = signedUrlSeconds + 60;

function checkWriter(pid: string) {
  if (!/^[1-9][0-9]*$/.test(pid) || realpathSync(`/proc/${pid}/cwd`) !== realpathSync(".")) throw Error();
  const env = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
  for (const key of ["DATABASE_URL", "CONVEX_TABLE_NUMBERS", "DEPLOY_TARGET"]) {
    if (!process.env[key] || !env.includes(`${key}=${process.env[key]}`)) throw Error();
  }
}

// The runtime role cannot lift its own fence. A stopped unit alone doesn't survive reboot.
async function control(action: string) {
  const runtime = new URL(process.env.DATABASE_URL!);
  const migration = new URL(process.env.MIGRATION_DATABASE_URL!);
  const role = runtime.username;
  if (![runtime, migration].every(url => ["postgres:", "postgresql:"].includes(url.protocol) &&
    url.hostname === "127.0.0.1" && !url.search && !url.hash && /^[a-z_][a-z0-9_]*$/.test(url.username)) ||
    role === migration.username || runtime.host !== migration.host || runtime.pathname !== migration.pathname ||
    !/^\/[a-zA-Z0-9_-]+$/.test(runtime.pathname)) throw Error();

  const db = new SQL({ url: migration.href, max: 1, connectionTimeout: 5 });
  try {
    const [server] = await db`select current_database() as name, current_user as admin,
      current_setting('server_version_num')::int / 10000 as version,
      (select rolcanlogin from pg_roles where rolname = ${role} and not rolsuper and not rolcreaterole) as login`;
    if (server.version !== 17 || server.name !== runtime.pathname.slice(1) || server.admin !== migration.username ||
      typeof server.login !== "boolean") throw Error();

    async function paused() {
      const [row] = await db`select "on" from worker_switches where name = 'crons'`;
      return row?.on;
    }
    async function idle() {
      // Includes delayed jobs and retries. Even a successful worker stop can strand an active job.
      const [row] = await db`select not exists (select from pgboss.job where state in ('created','retry','active')) as idle`;
      return row.idle === true;
    }
    // Pulls settled delayed cleanup forward for the running worker. False when waiting `seconds` more can't succeed:
    // a failed job, whose effect would be lost, or a job not due by then that won't be settled cleanup by then.
    async function promote(seconds: number) {
      const [row] = await db`with clock as (select pgboss.job_now() as now),
        cleanup as (
          select j.id, j.created_on from pgboss.job j
          cross join lateral (select case jsonb_typeof(j.data->'keys') when 'array' then j.data->'keys' else '[null]' end as keys) d
          where j.name = 'leagueDocuments.purge' and j.state = 'created' and jsonb_array_length(d.keys) > 0
            and (case jsonb_typeof(j.data) when 'object' then j.data - 'keys' - 'trigger' end) = '{}'::jsonb
            and not exists (select from jsonb_array_elements(d.keys) k where jsonb_typeof(k) <> 'string'
              or k #>> '{}' !~ ${temporary}
              or exists (select from league_uploads u where u.key = k #>> '{}' and u.status <> 'rejected')
              or exists (select from league_documents u where u.key = k #>> '{}' and u.status <> 'rejected')
              or exists (select from league_withdrawals u where u.key = k #>> '{}' and u.state <> 'rejected'))),
        promoted as (
          update pgboss.job j set start_after = clock.now from clock, cleanup
          where j.id = cleanup.id and j.state = 'created' and j.start_after > clock.now
            and cleanup.created_on <= clock.now - make_interval(secs => ${reach}))
        select not exists (select from pgboss.job where state = 'failed')
          and not exists (select from pgboss.job j, clock where j.state in ('created','retry')
            and j.start_after > clock.now + make_interval(secs => ${seconds}) and not exists (select from cleanup
              where cleanup.id = j.id and cleanup.created_on <= clock.now + make_interval(secs => ${seconds - reach}))) as viable`;
      return row.viable === true;
    }
    switch (action) {
      case "ready":
        if (!server.login || await paused() !== true) throw Error();
        break;
      case "stopped": {
        const [row] = await db`select not exists (select from pgboss.job where state='active') as stopped`;
        if (!row.stopped || await paused() !== true) throw Error();
        break;
      }
      case "pause":
      case "resume": {
        const pause = action === "pause";
        await db`insert into worker_switches (name,"on",changed_by,changed_at)
          values ('crons',${pause},'cutover',${Date.now()}) on conflict (name) do update
          set "on"=excluded."on",changed_by=excluded.changed_by,changed_at=excluded.changed_at,reason=null`;
        if (await paused() !== pause) throw Error();
        break;
      }
      case "drain":
        for (let i = 0; ; i++) {
          const viable = await promote(60 - i);
          if (viable && await idle()) break;
          if (!viable || i >= 60) throw Error();
          await Bun.sleep(1000);
        }
        break;
      case "fence":
        await db`alter role ${db(role)} nologin`;
        break;
      case "verify": {
        const [row] = await db`select not exists (select from pg_stat_activity where datname=current_database()
          and backend_type='client backend' and pid <> pg_backend_pid()) and not exists
          (select from pg_prepared_xacts where database=current_database()) as alone`;
        if (server.login || !row.alone || await paused() !== true || !await idle()) throw Error();
        break;
      }
      default: throw Error();
    }
  } finally { await db.close(); }
}

if (import.meta.main) {
  try {
    if (process.argv[2] === "writer") checkWriter(process.argv[3]!);
    else await control(process.argv[2]!);
  }
  catch { process.exitCode = 1; }
}
