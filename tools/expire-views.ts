import { loadConfig } from "../src/config";
import { createDb } from "../src/db/client";
import { runMutation } from "../src/functions";
import { expireDueViews } from "../src/modules/access/view-end";

const config = loadConfig(process.env);
const db = createDb(config.databaseUrl);
try {
  let total = 0, count: number;
  do {
    count = await runMutation({ db, config }, null, expireDueViews, {});
    total += count;
  } while (count > 0);
  console.log(`Expired ${total} views`);
} finally {
  await db.$client.close();
}
