import { mkdtemp, mkdir, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Installed separately from the builds it switches. The host supplies a bare repo and its read-only origin.
const branches = { staging: "main", production: "release" };
type Target = keyof typeof branches;
const units = ["gdgoc-api.service", "gdgoc-api-worker.service"];

type Operations = {
  run(cwd: string, args: string[], runtime?: boolean): Promise<string>;
  healthy(): Promise<boolean>;
  alert(message: string): Promise<void>;
};

async function currentBuild(link: string) {
  try { return await readlink(link); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** A rename changes current in one operation, with the old build still on disk for rollback. */
async function point(link: string, build: string) {
  const next = link + ".next";
  await rm(next, { force: true });
  await symlink(build, next);
  await rename(next, link);
}

export async function deploy(root: string, target: Target, ops: Operations) {
  const branch = branches[target];
  const current = join(root, "current"), builds = join(root, "builds"), repo = join(root, "repo.git");
  const failed = join(root, "failed"), pending = join(root, "switching");
  const git = (...args: string[]) => ops.run(repo, ["git", ...args]);
  const control = (action: string) => ops.run(root, ["systemctl", "--user", action, ...units]);
  const restart = async () => {
    await control("restart");
    if (!await ops.healthy()) throw new Error("health check failed");
    // systemctl with two names returns success when *either* is active.
    for (const unit of units) await ops.run(root, ["systemctl", "--user", "is-active", "--quiet", unit]);
  };
  let phase = "fetch", commit = "", build = "", previous: string | null = null;
  let switched = false;
  try {
    // A timeout or reboot may have interrupted the previous run between the rename and a successful check.
    if (await Bun.file(pending).exists()) {
      const saved = await Bun.file(pending).json() as { previous: string | null; commit: string; build: string };
      ({ previous, commit, build } = saved);
      phase = "interrupted switch";
      switched = true;
      throw new Error("Recover interrupted activation");
    }
    await git("fetch", "--quiet", "--no-tags", "origin", "refs/heads/" + branch);
    commit = await git("rev-parse", "--verify", "FETCH_HEAD^{commit}");
    if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error("Unexpected commit");
    previous = await currentBuild(current);
    if (previous && await Bun.file(join(previous, ".deploy-ok")).text() === commit) return;
    // Avoid a restart loop on a bad revision. A new tip gets a fresh attempt.
    if (await Bun.file(failed).exists() && await Bun.file(failed).text() === commit) return;

    phase = "build";
    await mkdir(builds, { recursive: true });
    build = await mkdtemp(join(builds, commit.slice(0, 12) + "-"));
    const archive = join(build, "source.tar");
    await git("archive", "--format=tar", "--output=" + archive, commit);
    await ops.run(build, ["tar", "-xf", archive]);
    await rm(archive);
    await ops.run(build, ["bun", "install", "--frozen-lockfile"]);
    await ops.run(build, ["bun", "run", "typecheck"]);
    phase = "migration";
    await ops.run(build, ["bun", "deploy/migrate.ts", target], true);
    phase = "switch";
    await writeFile(pending + ".next", JSON.stringify({ previous, commit, build }));
    await rename(pending + ".next", pending);
    await point(current, build);
    switched = true;
    phase = "restart or health check";
    await restart();
    await writeFile(join(build, ".deploy-ok"), commit);
    await rm(failed, { force: true });
    await rm(pending);
    console.log(`gdgoc-api ${target}: ${commit.slice(0, 12)} healthy`);
  } catch {
    let recovery = "current unchanged";
    if (switched) {
      try {
        if (previous) {
          await point(current, previous);
          await restart();
          recovery = "previous build healthy";
        } else {
          await control("stop");
          await rm(current, { force: true });
          recovery = "first build stopped";
        }
        await rm(pending, { force: true });
      } catch { recovery = "rollback failed, operator needed"; }
    }
    if (build) await writeFile(failed, commit).catch(() => {});
    // Never include command output, paths or environment variables in alerts.
    const message = `gdgoc-api ${target} ${commit.slice(0, 12)} failed during ${phase} (${recovery})`;
    await ops.alert(message).catch(() => console.error("Could not send deployment alert"));
    throw new Error(message);
  }
}

/** Only systemctl needs the user manager's connection details. Builds must not inherit runtime settings. */
export function commandEnv(command: string, env: Record<string, string | undefined>) {
  const { HOME, PATH, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS } = env;
  return command === "systemctl" ? { HOME, PATH, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS } : { HOME, PATH };
}

/** Normal nonzero exits already report the failed phase and rollback outcome in deploy(). */
export async function reportInterruption(target: Target, result: string | undefined, alert: Operations["alert"]) {
  if (result && ["timeout", "signal", "core-dump", "oom-kill", "watchdog"].includes(result)) {
    await alert(`gdgoc-api ${target} deployment interrupted (${result}); check service state and recovery`);
  }
}

if (import.meta.main) {
  const target = process.argv[2];
  if (target !== "production" && target !== "staging") throw new Error("Expected production or staging");
  const { HOME, PORT = "3340", INCIDENT_WEBHOOK_URL } = process.env;
  if (!HOME || !/^\d+$/.test(PORT)) throw new Error("Missing HOME or invalid PORT");
  async function alert(message: string) {
    if (!INCIDENT_WEBHOOK_URL?.startsWith("https://")) return;
    const response = await fetch(INCIDENT_WEBHOOK_URL, {
      method: "POST", headers: { "content-type": "application/json" }, redirect: "error",
      body: JSON.stringify({ content: message, allowed_mentions: { parse: [] } }), signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("Alert failed");
  }
  if (process.argv[3] === "--post-stop") {
    await reportInterruption(target, process.env.SERVICE_RESULT, alert).catch(() => console.error("Could not send deployment alert"));
  } else await deploy(join(HOME, "gdgoc-api"), target, {
    alert,
    async run(cwd, args, runtime) {
      // No app secrets in the fetch, archive or package install environment.
      const env = runtime ? process.env : commandEnv(args[0]!, process.env);
      const child = Bun.spawn(args, { cwd, env, stdout: "pipe", stderr: "ignore" });
      const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      if (code !== 0) throw new Error("Command failed");
      return output.trim();
    },
    async healthy() {
      for (let n = 0; n < 30; n++) {
        try {
          const response = await fetch(`http://127.0.0.1:${PORT}/health`, { redirect: "error", signal: AbortSignal.timeout(2000) });
          if (response.ok && (await response.json() as { ok?: unknown }).ok === true) return true;
        } catch { /* The API may still be starting. */ }
        await Bun.sleep(1000);
      }
      return false;
    },
  });
}
