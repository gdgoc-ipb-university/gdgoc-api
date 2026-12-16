import { checkTarget } from "../deploy/target";
import { bucketConfig } from "../packages/shared/src/lib/s3-sign";

export const count = 2000;
export const duration = 60 * 60_000;

// 20% in the first half, 50% in the next 25 min, 30% in the last five. No grace after close.
export function offset(i: number) {
  if (i < 400) return i * 4500;
  if (i < 1400) return 1_800_000 + (i - 400) * 1500;
  return 3_300_000 + (i - 1400) * 475;
}

export function percentiles(values: number[]) {
  values.sort((a, b) => a - b);
  const at = (p: number) => values.length ? Math.round(values[Math.ceil(values.length * p / 100) - 1]) : null;
  return { n: values.length, p50: at(50), p95: at(95), p99: at(99) };
}

export function plan(host: string, args: string[], env: Record<string, string | undefined>) {
  checkTarget(env.DEPLOY_TARGET, env.DISCORD_ROLE_IDS);
  const [target, id] = args;
  if (host !== "evergarden" || env.DEPLOY_TARGET !== "staging" || target !== "staging" || args.length !== 2 || !/^[a-f0-9]{16}$/.test(id)) throw Error("staging only");
  if (env.DATABASE_URL || env.API_URL || env.R2_ENDPOINT || env.LEAGUE_SUBMISSIONS_BUCKET || env.BETTER_AUTH_SECRET || env.CONVEX_TABLE_NUMBERS) throw Error("use an isolated environment");
  const bucket = `gdgoc-staging-load-${id}`;
  const storage = {
    R2_ACCOUNT_ID: env.LOAD_R2_ACCOUNT_ID, R2_ACCESS_KEY_ID: env.LOAD_R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY: env.LOAD_R2_SECRET_ACCESS_KEY, LEAGUE_SUBMISSIONS_BUCKET: bucket,
  };
  const config = bucketConfig(storage);
  if (!config || !/^[a-f0-9]{32}$/.test(storage.R2_ACCOUNT_ID ?? "") || !env.LOAD_PGPASSWORD) throw Error("missing fixture configuration");
  const admin = new URL("postgresql://league_load@127.0.0.1:55437/postgres");
  admin.password = env.LOAD_PGPASSWORD;
  const name = `league_load_${id}`;
  return { admin: admin.href, name, database: new URL(`/${name}`, admin).href, storage, config };
}

export function putTarget(address: string, input: ReturnType<typeof plan>["config"]) {
  const url = new URL(address);
  if (url.origin !== input.endpoint || url.username || url.password || !url.pathname.startsWith(`/${input.bucket}/league/incoming/`) || !url.searchParams.has("X-Amz-Signature")) throw Error("unexpected PUT destination");
  return url;
}
