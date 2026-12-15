import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdtemp, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandEnv, deploy, reportInterruption } from "./deploy";

// Real git archives, fresh build directories and atomic link swaps. No host account, service or webhook.
let root: string;
const fixture = (name: string) => join(root, name);
async function local(cwd: string, args: string[]) {
  const command = Bun.spawn(args, {
    cwd, env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    stdout: "pipe", stderr: "inherit",
  });
  const output = await new Response(command.stdout).text();
  if (await command.exited) throw new Error("Fixture command failed");
  return output.trim();
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "gdgoc-deploy-"));
  await local(root, ["git", "init", "--quiet", "--initial-branch=main", "source"]);
  const source = fixture("source");
  const commit = async (value: string) => {
    await writeFile(join(source, "version"), value);
    await local(source, ["git", "add", "version"]);
    await local(source, ["git", "-c", "user.name=Fixture", "-c", "user.email=test@example.com", "commit", "-qm", value]);
  };
  await commit("approved");
  await local(source, ["git", "branch", "release"]);
  await commit("new");
  await local(root, ["git", "clone", "--quiet", "--bare", fixture("source"), fixture("repo.git")]);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function host(health: boolean[] = [true], failOnce = "") {
  const log: string[] = [], alerts: string[] = [];
  return {
    log, alerts,
    async run(cwd: string, args: string[], runtime?: boolean) {
      if (["git", "tar"].includes(args[0]!)) return local(cwd, args);
      const name = args.join(" ");
      log.push(name);
      expect(Boolean(runtime)).toBe(name.includes("migrate"));
      if (failOnce && name.includes(failOnce)) { failOnce = ""; throw new Error("private command output"); }
      return "";
    },
    async healthy() { return health.shift() ?? false; },
    async alert(text: string) { alerts.push(text); },
  };
}
const version = () => Bun.file(fixture("current/version")).text();

it("keeps the session bus available to service control but out of builds and never forwards app settings", () => {
  const paths = { HOME: root, PATH: "/bin" };
  const session = { XDG_RUNTIME_DIR: root, DBUS_SESSION_BUS_ADDRESS: `unix:path=${root}/bus` };
  const runtime = { ...paths, ...session, DATABASE_URL: "fixture" };
  expect(commandEnv("systemctl", runtime)).toEqual({ ...paths, ...session });
  for (const cmd of ["git", "tar", "bun"]) expect(commandEnv(cmd, runtime)).toEqual(paths);
});

it("alerts on forced termination without echoing unknown results or duplicating ordinary failures", async () => {
  const { alert, alerts } = host();
  for (const outcome of ["success", "exit-code", "private", undefined]) await reportInterruption("staging", outcome, alert);
  expect(alerts).toEqual([]);
  for (const outcome of ["timeout", "signal", "core-dump", "oom-kill", "watchdog"]) {
    await reportInterruption("staging", outcome, alert);
    expect(alerts.at(-1)).toContain(`staging deployment interrupted (${outcome})`);
  }
});

it("deploys release to production, main to staging and skips a healthy tip", async () => {
  const prod = host();
  await deploy(root, "production", prod);
  expect(await version()).toBe("approved");
  expect(prod.log.slice(0, 4)).toEqual([
    "bun install --frozen-lockfile", "bun run typecheck", "bun deploy/migrate.ts production",
    "systemctl --user restart gdgoc-api.service gdgoc-api-worker.service",
  ]);
  const last = await readlink(fixture("current"));
  const same = host();
  await deploy(root, "production", same);
  expect(same.log).toEqual([]);
  await deploy(root, "staging", host());
  expect(await version()).toBe("new");
  expect(await Bun.file(join(last, "version")).text()).toBe("approved");
});

it("keeps the current build when migration fails and never forwards command output", async () => {
  await deploy(root, "production", host());
  const bad = host([], "migrate");
  await expect(deploy(root, "staging", bad)).rejects.toThrow("current unchanged");
  expect(await version()).toBe("approved");
  expect(bad.log.some((cmd) => cmd.includes("systemctl"))).toBe(false);
  expect(bad.alerts).toHaveLength(1);
  expect(bad.alerts[0]).not.toContain("private command output");
});

it("switches back after a failed health check, restarts both services and holds the failed revision", async () => {
  await deploy(root, "production", host());
  const bad = host([false, true]);
  await expect(deploy(root, "staging", bad)).rejects.toThrow("previous build healthy");
  expect(await version()).toBe("approved");
  expect(bad.log.filter((cmd) => cmd.includes("restart"))).toHaveLength(2);
  const again = host();
  await deploy(root, "staging", again);
  expect(again.log).toEqual([]);
});

it("stops the first failed deployment and checks the worker independently", async () => {
  const bad = host([true], "--quiet gdgoc-api-worker");
  await expect(deploy(root, "staging", bad)).rejects.toThrow("first build stopped");
  expect(bad.log.at(-1)).toContain("stop gdgoc-api.service gdgoc-api-worker.service");
  expect(await Bun.file(fixture("current/version")).exists()).toBe(false);
});

it("reports rollback failure and retries recovery before another activation", async () => {
  await deploy(root, "production", host());
  const bad = host([false, false]);
  await expect(deploy(root, "staging", bad)).rejects.toThrow("rollback failed");
  expect(await Bun.file(fixture("switching")).exists()).toBe(true);
  await expect(deploy(root, "staging", host())).rejects.toThrow("previous build healthy");
  expect(await Bun.file(fixture("switching")).exists()).toBe(false);
  expect(await version()).toBe("approved");
});
