# Compare reads

Run `bun tools/compare.ts` on the rehearsal host after loading the same snapshot on both sides. Configure these variables in the process environment. Use separate hosts for Convex and the API. Origins support HTTPS or loopback HTTP. Redirects fail.

| Variable | Purpose |
| --- | --- |
| `COMPARE_CONVEX_SITE` | Convex HTTP action origin for the bot |
| `COMPARE_CONVEX_URL` | Convex backend origin for [public queries](https://docs.convex.dev/http-api) |
| `COMPARE_API_URL` | Candidate API origin |
| `BOT_READ_KEY`, `BOT_SYNC_KEY` | The two deployments must agree on these distinct bot keys |
| `COMPARE_DISCORD_ID` | A test Discord ID for both lookups |
| `COMPARE_SEARCH` | Optional public query for memory search, default `imphnen` |
| `COMPARE_ACTOR` | One of `guest`, `member`, `staff` |
| `COMPARE_CONVEX_TOKEN`, `COMPARE_API_COOKIE` | For member and staff runs, a user JWT and the Cookie header value for the same account on the API |

Run all three actors separately. Use an onboarded account for member and a holder of `members.view` for staff. Keep credentials in the host's secret store. The tool sends user credentials only to the corresponding query host. Run again with a linked ID and with an unlinked ID to cover both outcomes.

The plan checks bot lists, each league guide, both Discord lookups, changes since zero, the first Gogo sync page and a memory search. Reads consume bot rate limits, refresh event or sync metadata and can call Voyage if enabled. Only compare isolated rehearsal copies. The tool never sends a sync push. Frontend reads cover auth, recruitment, profile and dashboard viewers. Member runs add the card. Staff runs also check dashboard statistics and the first member page.

Each output line gives a route name and a JSON Pointer to a difference, without printing values. Object key order is ignored. Array order matters, including memory search rank. The program reports clock differences separately when both server clocks are within five seconds of the request window and the changes cursor agrees with the shared overlap. Synchronize the clocks first.

Any other difference, failed request, invalid response, missing clock or expired signed-in session gives a nonzero exit. Review every difference before proceeding. Matching failures on both servers still fail. An equal result covers only the listed inputs and actor.

`bun test tools/compare.test.ts` uses an in-memory request handler and needs no credentials.

# Plan a delta

`bun tools/delta.ts BASE.zip SOURCE.zip TARGET.zip NEW_PLAN.jsonl` reads three native Convex snapshots with storage and the Better Auth component. It needs Info-ZIP `unzip`. The synthetic fixture tests also need `zip`. Keep all archives and plans outside the checkout on the rehearsal host.

Use the common baseline first, then the side whose writes should move, then the receiving side as it stands now. To simulate rollback, use the snapshot the two sides last shared at the switch, followed by the new writer and the restored destination. This step expects all three inputs in the native ZIP format. It plans changes only. It cannot export Postgres or write into Convex.

For each table the planner keeps three sets of rows in memory, keyed by ID. It preserves target-only writes, recognizes identical changes on both sides, and marks different changes to the same row as conflicts. A missing table, damaged document or corrupt incoming file stops planning. The tool reads archive entries directly and verifies the size and SHA-256 of storage objects due to move.

The terminal receives counts by table. The new owner-only JSONL file lists IDs, operations and changed field names. Use a new path for each run. Only plans ending in a complete record are valid. Exit 0 means no conflicts, exit 2 means a complete plan needs manual conflict review, and exit 1 means planning failed. No data is applied.

Run `bun test tools/delta.test.ts` for synthetic forward and reverse snapshots, conflicts and invalid inputs.
