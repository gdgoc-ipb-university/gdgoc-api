import { expect, it } from "bun:test";
import { count, duration, offset, percentiles, plan, putTarget } from "./league-load-plan";

const fixture = {
  DEPLOY_TARGET: "staging", LOAD_R2_ACCOUNT_ID: "1".repeat(32), LOAD_R2_ACCESS_KEY_ID: "fixture",
  LOAD_R2_SECRET_ACCESS_KEY: "fixture", LOAD_PGPASSWORD: "fixture",
};
const args = ["staging", "0123456789abcdef"];

it("refuses any production target, shared runtime settings, remote endpoint or unsafe run name", () => {
  expect(() => plan("aws-dev", args, fixture)).toThrow();
  expect(() => plan("evergarden", ["production", args[1]], fixture)).toThrow();
  expect(() => plan("evergarden", ["staging", "0123456789abcdef;"], fixture)).toThrow();
  for (const override of [{ DEPLOY_TARGET: "production" }, { DATABASE_URL: "postgres://remote" }, { R2_ENDPOINT: "https://example.org" },
    { LEAGUE_SUBMISSIONS_BUCKET: "shared" }, { LOAD_R2_ACCOUNT_ID: "example.org/" }, { DISCORD_ROLE_IDS: "enabled" }]) {
    expect(() => plan("evergarden", args, { ...fixture, ...override })).toThrow();
  }
});

it("restricts upload traffic to the run's own incoming objects, including after URL normalization", () => {
  const { config, database } = plan("evergarden", args, fixture);
  expect(new URL(database).host).toBe("127.0.0.1:55437");
  expect(new URL(database).pathname).toBe("/league_load_0123456789abcdef");
  const root = `${config.endpoint}/gdgoc-staging-load-0123456789abcdef/league/incoming/`;
  const put = `${root}key?X-Amz-Signature=fixture`;
  expect(putTarget(put, config).href).toBe(put);
  for (const wrong of [put.replace(config.endpoint, "https://example.org"), put.replace("load-", "other-"), put.replace("incoming/", "incoming/../verified/"), `${root}unsigned`]) {
    expect(() => putTarget(wrong, config)).toThrow();
  }
});

it("distributes 80% of starts into the final half hour and reports nearest-rank latency tails", () => {
  const due = Array.from({ length: count }, (_, index) => offset(index));
  expect(due.filter((at) => at >= duration / 2)).toHaveLength(1600);
  expect(due.filter((at) => at >= duration - 300_000)).toHaveLength(600);
  expect(due.every((at, i) => at >= 0 && at < duration && (!i || at > due[i - 1]))).toBe(true);
  expect(percentiles([90, 10, 30, 40, 20])).toEqual({ n: 5, p50: 30, p95: 90, p99: 90 });
  expect(percentiles(Array.from({ length: 100 }, (_, i) => 100 - i))).toEqual({ n: 100, p50: 50, p95: 95, p99: 99 });
});
