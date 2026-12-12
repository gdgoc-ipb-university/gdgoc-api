import { SQL } from "bun";
import { readFileSync, realpathSync } from "node:fs";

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
        for (let i = 0; !await idle(); i++) {
          if (i >= 60) throw Error();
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
