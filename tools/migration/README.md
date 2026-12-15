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
| `COMPARE_PHOTO_BUCKET_URL` | Trusted path-style bucket URL, e.g. `https://storage.example/member-photos`. Required to verify differing uploaded photo URLs. No query string or credentials. |
| `COMPARE_EXPORT` | Path to the same T0 ZIP passed to conversion. Required together with the bucket URL for uploaded photo comparisons. |
| `COMPARE_ACTOR` | One of `guest`, `member`, `staff` |
| `COMPARE_CONVEX_TOKEN`, `COMPARE_API_COOKIE` | For member and staff runs, a user JWT and the Cookie header value for the same account on the API |

Run all three actors separately. Use an onboarded account for member and a holder of `members.view` for staff. Keep credentials in the host's secret store. The tool sends user credentials only to the corresponding query host. Run again with a linked ID and with an unlinked ID to cover both outcomes.

The plan checks bot lists, each league guide, both Discord lookups, changes since zero, the first Gogo sync page and a memory search. Reads consume bot rate limits, refresh event or sync metadata and can call Voyage if enabled. Only compare isolated rehearsal copies. The tool never sends a sync push. Frontend reads cover auth, recruitment, profile and dashboard viewers. Member runs add the card. Staff runs also check dashboard statistics and the first member page.

Each output line gives a route name and a JSON Pointer to a difference, without printing values. Object key order is ignored. Array order matters, including memory search rank. The program reports clock differences separately when both server clocks are within five seconds of the request window and the changes cursor agrees with the shared overlap. Synchronize the clocks first.

Profile differences count as mapped only when the complete API row equals the converted document, including the original ID and creation time, null optionals and owner-specific photo key. For different uploaded photo URLs on the dashboard and card, both downloads must match the export's content type, size and SHA-256 within the photo size limit. The tool fetches only from `COMPARE_CONVEX_URL/api/storage/` and the exact `photos/<ownerId>/<storageId>` path in the trusted bucket, without user or bot headers. Without both settings, mismatched URLs fail. The output identifies verified differences separately.

Any other difference, failed request, invalid response, missing clock or expired signed-in session gives a nonzero exit. Review every difference before proceeding. Matching failures on both servers still fail. An equal result covers only the listed inputs and actor.

`bun test tools/compare.test.ts` uses an in-memory request handler and synthetic ZIPs (`zip` and `unzip`), with no credentials.

# Plan a delta

`bun tools/delta.ts BASE.zip SOURCE.zip TARGET.zip NEW_PLAN.jsonl` reads three native Convex snapshots with storage and the Better Auth component. It needs Info-ZIP `unzip`. The synthetic fixture tests also need `zip`. Keep all archives and plans outside the checkout on the rehearsal host.

Use the common baseline first, then the side whose writes should move, then the receiving side as it stands now. To simulate rollback, use the snapshot the two sides last shared at the switch, followed by the new writer and the restored destination. This step expects all three inputs in the native ZIP format. It plans changes only. It cannot export Postgres or write into Convex.

For each table the planner keeps three sets of rows in memory, keyed by ID. It preserves target-only writes, recognizes identical changes on both sides, and marks different changes to the same row as conflicts. A missing table, damaged document or corrupt incoming file stops planning. The tool reads archive entries directly and verifies the size and SHA-256 of storage objects due to move.

The terminal receives counts by table. The new owner-only JSONL file lists IDs, operations and changed field names. Use a new path for each run. Only plans ending in a complete record are valid. Exit 0 means no conflicts, exit 2 means a complete plan needs manual conflict review, and exit 1 means planning failed. No data is applied.

Run `bun test tools/delta.test.ts` for synthetic forward and reverse snapshots, conflicts and invalid inputs.

# Convert a snapshot

Use a fresh database with the API migrations applied, before starting the API, seeding roles or resuming workers. Set `MIGRATION_DATABASE_URL` to that empty database. The tool does not use the server's default database URL. Keep the ZIP outside the checkout and include file storage and the Better Auth component.

1. Run `bun tools/convert.ts EXPORT.zip`. This checks referenced files, inserts the rows in one transaction, rebuilds member counts and rolls the transaction back. No uploads occur.
2. Review the table counts. Configure the R2 credentials and the two buckets as needed, using the same settings as the candidate API. Use isolated rehearsal buckets for fixtures.
3. Run `bun tools/convert.ts EXPORT.zip --apply` to copy the files and commit. Run the read comparison on the resulting snapshot before planning the final delta.

The import uses app table names from the Drizzle schema and the five Better Auth models under `_components/betterAuth/`. App IDs and fractional creation times survive. Better Auth retains its original IDs and converts millisecond timestamps to database dates. Its Convex JWT signing keys are skipped. Unmapped populated tables and fields stop conversion. Worker state stays local. The import refuses a nonempty destination, even on a second run.

For [cutover](CUTOVER.md), take T0 on the reviewed live build **before arm**. Include both Convex-only streams and their table numbers even when empty. `cutoverWork` must be empty. `cutoverControl` may be empty or contain one valid protocol 2 receipt from a **different** cycle, including a partial receipt after abort. Never remove a marker or lease to make an export qualify. Neither table becomes Postgres data or delta edits. Reverse export preserves both frozen TARGET streams verbatim; compare them on re-export before thaw.

`bun tools/migration/reverse-manifest.ts ZIP` prints the native table map for ordinary snapshots. For a cycle use these stricter forms with the same output:

- `ZIP TARGET REVISION CYCLE` for T0, using the planned deployment target, web SHA and cycle.
- `ZIP TARGET REVISION CYCLE ARMED HELD STORAGE CLOSED PROOF` for T1, frozen rollback destinations, reverse output and re-export. Require the complete v2 receipt matching the journal's four millisecond stamps and evidence digest. A matching table map alone does not establish this binding.

Stop for review on an unknown document stream, duplicate stats rows or unknown counter or division. The delta also checks that even unchanged photo and assignment references still have storage metadata. Keep both exports intact.

| Source reference | Bucket | Key |
| --- | --- | --- |
| Member profile photo | `MEMBER_PHOTOS_BUCKET` | `photos/<ownerId>/<storageId>` |
| Assignment submission file | `ASSIGNMENT_SUBMISSIONS_BUCKET` | `submissions/<ownerId>/<storageId>` |

The uploader uses `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, and `R2_ACCOUNT_ID` or `R2_ENDPOINT`. It preserves the content type and uses create-only PUT. If an object already exists, a retry checks the content and type. File copies happen before the database transaction. A failed import may leave copied objects. Leave them in place for a retry with the same snapshot. Unreferenced blobs stay in the original ZIP.

`bun test tools/convert.test.ts` uses disposable Postgres databases and a local storage stub.

# Apply a Postgres delta

Use the same database, bucket configuration and export options as conversion. Put the original export used to seed this database first, then the newer export. Confirm the database, origins, table inventory and export times independently. The tool rejects a destination without the initial member stats row, but cannot prove which archive seeded it. Keep writers and workers paused for a standalone rehearsal. During the controlled switch the API can already accept writes; follow [the journal and recovery procedure](CUTOVER.md) instead of manually repeating these steps.

1. Run `bun tools/apply-delta.ts BASE.zip SOURCE.zip` to preview the number of pending edits per table. Resolve any row conflicts before continuing. A preview checks changed file references and database contents. It does not attempt writes or exercise database constraints.
2. Run the same command with `--apply`. This copies or verifies newly referenced objects, checks for conflicts again and writes all pending changes in a serializable transaction. A profile change triggers a member counts rebuild in that transaction.
3. Preview again. Expect no pending rows. Validate reads against the new snapshot.

A destination-only change survives. If the destination already matches a source edit, that edit is skipped. Any other concurrent change to the same row stops the whole batch. Exit 2 reports conflicting tables without row IDs. Exit 1 reports an error such as a failed constraint. In both cases copied objects may remain. The tool never deletes old objects.

`bun test tools/apply-delta.test.ts` covers preview, insert, update, delete, retry, conflicts, a failed constraint and restoring the older snapshot by swapping the ZIPs. That last operation undoes these edits in Postgres. Moving new Postgres writes back into Convex requires a separate rollback path.
