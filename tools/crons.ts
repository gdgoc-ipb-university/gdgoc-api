// The worker's switch and its crons, from a shell:
//   bun tools/crons.ts status            whether crons are paused, and each cron with its handler
//   bun tools/crons.ts pause [reason]     scheduled runs do nothing until resumed; no restart needed
//   bun tools/crons.ts resume
//   bun tools/crons.ts run <name>         run one cron's handler now, here, paused or not
//   bun tools/crons.ts check              exit 1 while a listed cron or one-off job has no handler (the "Cron handlers" CI job)
import { jobHandlers, missingHandlers } from "../src/jobs/handlers";
import { jobs } from "../src/jobs/queues";
import { crons } from "../src/jobs/schedule";

const [command, ...rest] = process.argv.slice(2);

if (command === "check") {
  const missing = [...missingHandlers(crons), ...missingHandlers(jobs)];
  for (const spec of missing) {
    console.error(`${spec.name} (${"cron" in spec ? `${spec.cron} UTC` : "one-off job"}, ${spec.what}) has no handler yet: ${spec.owner}`);
  }
  const total = crons.length + jobs.length;
  console.log(missing.length ? `${missing.length} of ${total} crons and jobs have no handler.` : `All ${total} crons and jobs have a handler.`);
  process.exit(missing.length ? 1 : 0);
}

const { loadConfig } = await import("../src/config");
const { createDb } = await import("../src/db/client");
const { cronsPaused, setCronsPaused } = await import("../src/jobs/switch");
const config = loadConfig(process.env);
const db = createDb(config.databaseUrl, { max: 2 });
const who = `cli:${process.env.USER ?? "unknown"}`;
try {
  if (command === "pause" || command === "resume") {
    await setCronsPaused(db, command === "pause", who, rest.join(" ") || null);
    console.log(command === "pause" ? "Crons paused." : "Crons resumed.");
  } else if (command === "status") {
    console.log(`Crons are ${await cronsPaused(db) ? "PAUSED" : "running"}.`);
    for (const spec of crons) console.log(`${spec.cron.padEnd(12)} ${spec.name.padEnd(28)} ${jobHandlers[spec.name] ? "handler" : `no handler (${spec.owner})`}`);
    for (const spec of jobs) console.log(`${"one-off".padEnd(12)} ${spec.name.padEnd(28)} ${jobHandlers[spec.name] ? "handler" : `no handler (${spec.owner})`}`);
  } else if (command === "run") {
    const spec = crons.find((row) => row.name === rest[0]);
    const handler = spec && jobHandlers[spec.name];
    if (!handler) throw new Error(spec ? `${spec.name} has no handler yet (${spec.owner})` : `Unknown cron "${rest[0] ?? ""}"`);
    // A handler may send its own continuation, so a run by hand gets a queue that only sends.
    const { SQL } = await import("bun");
    const { createBoss } = await import("../src/jobs/worker");
    const queueClient = new SQL({ url: config.databaseUrl, max: 2 });
    const boss = createBoss(queueClient, { sendOnly: true });
    let result: unknown;
    try {
      await boss.start();
      result = await handler({ db, config, boss, signal: new AbortController().signal }, {});
    } finally {
      await boss.stop({ graceful: false, close: false });
      await queueClient.close();
    }
    console.log(`${spec.name} done${result === undefined ? "" : `: ${JSON.stringify(result)}`}`);
  } else {
    throw new Error("Usage: bun tools/crons.ts status | pause [reason] | resume | run <name> | check");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await db.$client.close();
}
