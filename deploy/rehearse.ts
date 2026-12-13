// Invoked only by rehearse-local.sh, including from the synthetic cluster's archive_command.
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sql";
import { migrate } from "drizzle-orm/bun-sql/migrator";
import { backup } from "./backup";

const { PGHOST, PGPORT, SPOOL } = process.env;
if (!PGHOST?.startsWith("/") || !SPOOL || !PGPORT) throw new Error("Missing rehearsal fixture");
const destination = "fixture:local/cluster";
const local = {
  destination,
  async run(args: string[]) {
    if (args[0] === "rclone") {
      const key = args.at(-1)!.slice(destination.length + 1);
      await cp(args.at(-2)!, join(SPOOL!, key), { recursive: true });
      return;
    }
    if (args[0] === "pg_basebackup") args.push("--checkpoint=fast");
    if (await Bun.spawn(args, { stderr: "ignore", stdout: "ignore" }).exited) throw new Error(`${args[0]} failed`);
  },
  async success(kind: string) {
    console.log(`Staged ${kind} with completion marker`);
  },
};

if (process.argv[2] === "archive") {
  await backup("archive", local, process.argv[3], process.argv[4]);
} else if (process.argv[2] === "snapshot") {
  if (process.argv[3] === "migrate") {
    const client = new Bun.SQL({ path: PGHOST, port: PGPORT, username: "gdgoc", database: "postgres", max: 1 });
    try {
      await migrate(drizzle({ client }), { migrationsFolder: "drizzle" });
    } finally {
      await client.close();
    }
  }
  for (const kind of ["dump", "base"] as const) await backup(kind, local);
} else throw new Error("Expected archive or snapshot");
