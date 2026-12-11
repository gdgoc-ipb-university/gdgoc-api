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
