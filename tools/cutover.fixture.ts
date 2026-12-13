import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished } from "bun:test";

export function fixture(target = "staging") {
  const home = mkdtempSync(join(tmpdir(), "gdgoc-cutover-"));
  onTestFinished(() => rmSync(home, { recursive: true }));
  const root = join(home, "gdgoc-api"), state = join(root, "cutover"), app = join(root, "current");
  const production = target === "production", domain = production ? "gdgocipb.com" : "gdgocipb.space";
  const web = join(home, production ? "gdgoc-web-prod" : "gdgoc-web-staging");
  const text = (path: string) => readFileSync(path, "utf8").trim();
  const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
  function put(path: string, body: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, body + "\n", { mode: 0o600 });
  }
  const revision = "a".repeat(40), api = "b".repeat(40);
  const runtime = { DATABASE_URL: "synthetic", CONVEX_TABLE_NUMBERS: "native", API_URL: `https://api.${domain}`,
    SITE_URL: `https://www.${domain}`, LEAGUE_URL: `https://league.${domain}` };
  put(join(home, "credentials/gdgoc-api/runtime.env"), Object.entries(runtime).map(([k, v]) => `${k}=${v}`).join("\n"));
  put(join(home, ".config/gdgoc-api/target.env"), `DEPLOY_TARGET=${target}`);
  put(join(home, ".local/state/gdgoc-web/functions"), revision);
  put(join(app, ".deploy-ok"), api);
  for (const name of ["convex", "elysia"]) {
    const build = join(web, "builds", name);
    put(join(build, ".backend"), name);
    put(join(build, ".next/BUILD_ID"), name);
    put(join(build, ".deploy-commit"), revision);
  }
  put(join(web, "builds/convex/.deploy-ok"), "");
  symlinkSync("builds/convex", join(web, "current"));
  for (const path of ["cutover.sh", "cutover"]) cpSync(join(import.meta.dir, path), join(app, "tools", path), { recursive: true });
  for (const path of ["reverse-delta", "apply-delta", "delta", "migration/reverse-download", "migration/reverse-manifest"]) {
    put(join(app, `tools/${path}.ts`), "");
  }
  mkdirSync(join(home, "bin"));
  mkdirSync(join(state, "cli/node_modules/.bin"), { recursive: true, mode: 0o700 });
  const stub = join(import.meta.dir, "cutover.test.sh");
  for (const name of ["bun", "ssh", "curl", "systemctl", "cf", "date", "sync"]) symlinkSync(stub, join(home, "bin", name));
  symlinkSync(stub, join(state, "cli/node_modules/.bin/convex"));
  put(join(home, "mode"), "live");
  put(join(home, "paused"), "false");
  put(join(home, "ingress"), JSON.stringify({ ingress: [
    { hostname: "convex.gdgocipb.com", service: "http://localhost:3310" },
    { hostname: "convex-site.gdgocipb.com", service: "http://localhost:3311" }, { service: "http_status:404" },
  ] }));
  const base = join(state, "T0.zip");
  const zip = Bun.spawnSync(["python3", "-c", `
import shutil,sys,zipfile
with zipfile.ZipFile("native.zip","w") as f:
    for name in ["_tables","_components/betterAuth/_tables","_storage","cutoverWork"]:
        f.writestr(name + "/documents.jsonl","")
    f.writestr("members/documents.jsonl",'{"_id":"person"}')
shutil.copyfile("native.zip",sys.argv[1])
with zipfile.ZipFile(sys.argv[1],"a") as f:
    f.writestr("cutoverControl/documents.jsonl","")
`, base], { cwd: home });
  expect(zip.exitCode).toBe(0);
  const plan = join(state, "plan"), cycle = "e".repeat(64);
  const hashes = ["live", "holding", "preparing", "frozen"].map(mode => {
    const file = join(state, mode + ".json");
    put(file, mode);
    return hash(file);
  });
  put(plan, `${target} ${revision} convex elysia ${api} ${hash(base)} ${hashes.join(" ")} ${cycle}`);
  put(join(home, "receipt"), '{"armedAt":null,"heldAt":null,"storageUntil":null,"closedAt":null,"evidence":null}');
  put(join(state, "evidence"), "synthetic review");
  const proof = hash(join(state, "evidence"));
  let now = 1_797_000_000;
  function approval(action: string) {
    const route = production ? "cf" : `webhook:${action === "switch" ? runtime.API_URL : "https://proficient-bandicoot-256.convex.site"}/league/payments/ngonlenin`;
    const certified = action === "certify" || action === "switch" || (action === "rollback" && Bun.file(join(state, "journal")).size &&
      text(join(state, "journal")).endsWith(proof));
    return `${now + 600} ${production ? "Aldio" : "rehearsal"} ${target} ${action} ${hash(plan)} ${route} ${certified ? proof : "-"}`;
  }
  function run(action: string, vars: Record<string, string | undefined> = {}, approvalLine = approval(action)) {
    put(join(home, "trace"), "");
    put(join(state, "approve"), approvalLine);
    const command = ["bash", "tools/cutover.sh", action];
    if (vars.LOCK) command.unshift("flock", join(root, "deploy.lock"));
    const child = Bun.spawnSync(command, { cwd: app, env: {
      HOME: home, PATH: `${home}/bin:/usr/bin:/bin`, REVISION: revision, DEPLOY_TARGET: target, ...runtime,
      NOW: String(now), CYCLE: cycle, PROOF: proof,
      MIGRATION_DATABASE_URL: "synthetic", BOT_READ_KEY: "private-key", CUTOVER_COOKIE: "private-cookie",
      ...(production ? { CONVEX_SELF_HOSTED_URL: "https://convex.gdgocipb.com", CONVEX_SELF_HOSTED_ADMIN_KEY: "private-admin",
        CLOUDFLARE_ACCOUNT_ID: "d".repeat(32), CF_TUNNEL_ID: "00000000-0000-0000-0000-000000000000" }
        : { CONVEX_DEPLOY_KEY: "dev:proficient-bandicoot-256|private-key" }), ...vars,
    } });
    const messages = child.stderr.toString() + child.stdout.toString();
    expect(messages).not.toContain("private-");
    return { code: child.exitCode, trace: text(join(home, "trace")), messages };
  }
  return { run, approval, put, state, home, hash, plan, text, proof, cycle,
    nowMs: () => now * 1000, advance(seconds: number) { now += seconds; }, link: () => readlinkSync(join(web, "current")) };
}
