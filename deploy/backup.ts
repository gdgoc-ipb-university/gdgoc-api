import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

type Operation = "dump" | "base" | "archive";
type Backup = {
  destination: string;
  run(command: string[]): Promise<void>;
  success(kind: "dump" | "base"): Promise<void>;
};

/** Keep each cluster's physical recovery chain apart. Never guess a remote, bucket or prefix. */
export async function backup(kind: Operation, { destination, run, success }: Backup, path?: string, file?: string) {
  if (!/^[\w-]+:[\w.-]+\/[\w.-]+(?:\/[\w.-]+)*$/.test(destination) || destination.split(/[/:]/).some((part) => /^\.{1,2}$/.test(part))) {
    throw new Error("Expected GDGOC_BACKUP_REMOTE in remote:bucket/cluster form");
  }
  const upload = (source: string, key: string, directory = false) =>
    run(["rclone", directory ? "copy" : "copyto", "--immutable", "--checksum", source, destination + "/" + key]);
  if (kind === "archive") {
    // archive_command passes PostgreSQL's own %p and %f, including history files on a timeline change.
    if (!path || !file || path !== "pg_wal/" + file || !/^(?:[0-9A-F]{24}(?:\.[0-9A-F]{8}\.backup|\.partial)?|[0-9A-F]{8}\.history)$/.test(file)) {
      throw new Error("Invalid WAL path");
    }
    // PostgreSQL retries on any non-zero exit. Never acknowledge a failed upload.
    await upload(path, "wal/" + file);
    return;
  }
  const work = await mkdtemp(join(tmpdir(), "gdgoc-backup-"));
  try {
    const key = kind + "/" + new Date().toISOString().replaceAll(":", "-") + "-" + crypto.randomUUID();
    const data = join(work, "data");
    if (kind === "dump") {
      await run(["pg_dump", "--no-password", "--format=custom", "--file", data]);
      await run(["pg_restore", "--list", data]);
      await upload(data, key + "/database.dump");
    } else {
      // WAL recovery starts with a physical base backup. A logical pg_dump cannot serve that purpose.
      await run(["pg_basebackup", "--no-password", "--format=tar", "--gzip", "--wal-method=stream", "--pgdata", data]);
      await upload(data, key + "/cluster", true);
    }
    const marker = join(work, "complete");
    await writeFile(marker, key + "\n");
    await upload(marker, key + "/complete");
    await success(kind);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** Persistent timers can fire before PostgreSQL finishes crash recovery. Only retry readiness, never an upload. */
export async function waitForPostgres(probe: () => Promise<number>, pause: () => Promise<void>) {
  for (let attempt = 1; ; attempt++) {
    const code = await probe();
    if (code === 0) return;
    if ((code !== 1 && code !== 2) || attempt === 60) throw new Error("PostgreSQL is not ready for backup");
    await pause();
  }
}

/** Kuma can return an HTTP success with a rejected push. Keep the response and URL out of errors. */
export async function requireHeartbeat(response: Response | null) {
  const body = response?.ok ? await response.json().catch(() => null) : null;
  if (!body || typeof body !== "object" || !("ok" in body) || body.ok !== true) {
    throw new Error("Backup completed but monitor push failed");
  }
}

if (import.meta.main) {
  const [, , kind, path, file] = process.argv;
  if (kind !== "archive" && kind !== "dump" && kind !== "base") throw new Error("Expected dump, base or archive");
  const { GDGOC_BACKUP_REMOTE, RCLONE_CONFIG, PGDATABASE, PGPASSFILE, PGHOST, PGUSER, KUMA_PUSH_URL } = process.env;
  if (!GDGOC_BACKUP_REMOTE || !RCLONE_CONFIG) throw new Error("Missing backup destination or rclone configuration");
  if (kind !== "archive" && (!PGDATABASE || !PGUSER || !PGHOST || !PGPASSFILE || !KUMA_PUSH_URL?.startsWith("https://"))) {
    throw new Error("Missing database or monitoring configuration");
  }
  if (kind !== "archive") {
    await waitForPostgres(
      () => Bun.spawn(["pg_isready", "--quiet", "--timeout=2"], { stdout: "ignore", stderr: "ignore" }).exited,
      () => Bun.sleep(2000),
    );
  }
  await backup(kind, {
    destination: GDGOC_BACKUP_REMOTE,
    async run(command) {
      const child = Bun.spawn(command, { stdout: "ignore", stderr: "ignore" });
      if (await child.exited !== 0) throw new Error(`${command[0]} failed during ${kind}`);
    },
    async success() {
      // The monitor expects a heartbeat only after the last successful upload.
      const result = await fetch(KUMA_PUSH_URL!, { redirect: "error", signal: AbortSignal.timeout(10_000) }).catch(() => null);
      await requireHeartbeat(result);
    },
  }, path, file);
}
