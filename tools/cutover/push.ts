import { createHash } from "node:crypto";
import { brotliCompressSync, constants } from "node:zlib";

// Convex 1.46 deploy2 protocol. `deploy` itself bundles at push time. Use the complete
// --write-push-request artifact instead, with the credential stripped before review.
export async function push(path: string, digest: string, deploy: boolean, request = fetch) {
  const bytes = await Bun.file(path).bytes();
  if (createHash("sha256").update(bytes).digest("hex") !== digest) throw Error();
  const bundle = JSON.parse(new TextDecoder().decode(bytes));
  if ("adminKey" in bundle || bundle.forCodegen || bundle.appDefinition.unchangedModuleHashes.length ||
    !bundle.appDefinition.changedModules.length || !bundle.componentDefinitions.length ||
    bundle.appDefinition.udfServerVersion !== "1.46.0") throw Error();
  if (!deploy) return;

  const adminKey = process.env.CONVEX_DEPLOY_KEY || process.env.CONVEX_SELF_HOSTED_ADMIN_KEY;
  const origin = process.env.CUTOVER_CONVEX;
  if (!adminKey || !origin) throw Error();
  async function post(operation: string, fields: object) {
    const json = JSON.stringify({ ...fields, adminKey, dryRun: false });
    const response = await request(`${origin}/api/deploy2/${operation}`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(60_000),
      headers: { Authorization: `Convex ${adminKey}`, "Convex-Client": "npm-cli-1.46.0",
        "Content-Type": "application/json", "Content-Encoding": "br" },
      body: brotliCompressSync(json, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }),
    });
    if (!response.ok) throw Error();
    return await response.json() as Record<string, unknown>;
  }
  const startPush = await post("start_push", bundle);
  if (!startPush.schemaChange) throw Error();
  for (let i = 0; ; i++) {
    const status = await post("wait_for_schema", { schemaChange: startPush.schemaChange, timeoutMs: 5000 });
    if (status.type === "complete") break;
    if (status.type !== "inProgress" || i >= 11) throw Error();
  }
  const diff = await post("finish_push", { startPush, message: "E20 reviewed cutover" });
  if (!diff.componentDiffs || !diff.authDiff) throw Error();
}

if (import.meta.main) {
  const [action, path, digest] = process.argv.slice(2);
  try {
    if (!path || !digest || (action !== "check" && action !== "push")) throw Error();
    await push(path, digest, action === "push");
  } catch { process.exitCode = 1; }
}
