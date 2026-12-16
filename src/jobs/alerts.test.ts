import { afterAll, beforeAll, expect, it, mock, spyOn } from "bun:test";
import { testConfig } from "../../test/config";
import { type TestDatabase, testDatabase } from "../../test/db";
import { jobAlerts } from "./alerts";

let database: TestDatabase;
beforeAll(async () => { database = await testDatabase(); });
afterAll(() => database.drop());

it("posts a job's last failure once per window, naming the job and the error without secrets or mentions", async () => {
  spyOn(console, "error").mockImplementation(() => {});
  const posts: string[] = [];
  const fetcher = mock(async (_url: RequestInfo | URL, init?: RequestInit) => {
    posts.push((JSON.parse(String(init?.body)) as { content: string }).content);
    return new Response(null, { status: 204 });
  });
  const alert = jobAlerts(database.db, testConfig({ INCIDENT_WEBHOOK_URL: "https://discord.example/webhook", API_URL: "https://api.example.org" }), fetcher as unknown as typeof fetch);
  await alert("discordRoles.reconcile", new Error("Discord answered 500 for https://user:pass@discord.example"), 4);
  await alert("discordRoles.reconcile", new Error("again"), 4);
  await alert("memberCounts.rebuild", new Error("other"), 1);
  expect(posts).toHaveLength(2);
  expect(posts[0]).toContain("**Job alert** from the worker · api.example.org");
  expect(posts[0]).toContain("Job: `discordRoles.reconcile`, failed after 4 tries");
  expect(posts[0]).not.toContain("user:pass");
  expect(posts[1]).toContain("`memberCounts.rebuild`, failed after 1 try");
  await alert("leagueUploads.reconcile", new Error("2 overdue"), 0);
  await alert("leagueUploads.reconcile", new Error("3 overdue"), 0);
  expect(posts).toHaveLength(3);
  expect(posts[2]).toContain("`leagueUploads.reconcile`, overdue");
  expect(JSON.parse(String(fetcher.mock.calls[0]![1]!.body))).toMatchObject({ allowed_mentions: { parse: [] } });
});

it("only logs without a webhook, and never throws when posting fails", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const fetcher = mock(async () => { throw new Error("network down"); });
  await jobAlerts(database.db, testConfig(), fetcher as unknown as typeof fetch)("gogo.purge", new Error("boom"), 2);
  expect(fetcher).not.toHaveBeenCalled();
  await jobAlerts(database.db, testConfig({ INCIDENT_WEBHOOK_URL: "https://discord.example/webhook" }), fetcher as unknown as typeof fetch)("gogo.purge", new Error("boom"), 2);
  expect(log).toHaveBeenCalledWith("Job gogo.purge failed after 2 tries: Error: boom");
});
