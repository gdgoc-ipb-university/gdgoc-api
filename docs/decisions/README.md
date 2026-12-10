# Decision log

Each file here records one decision about this API or how it is built: what was decided, why, and what it costs. Decisions are made on issues and epics; a record keeps the reason findable after the issue is closed.

Decisions that span both repositories, such as moving off Convex, are recorded in [gdgoc-web's decision log](https://github.com/gdgoc-ipb-university/gdgoc-web/tree/main/docs/decisions) and linked from here. Numbers here are this repository's own.

## When to write one

Write a record when a decision settles something a later change could undo by accident: a library choice, a route or response contract, how a job runs. A choice that only affects one file belongs in a code comment or the pull request.

## Format

Copy [`0000-template.md`](0000-template.md) to the next free number with a short kebab-case title and fill in the status, date, links, context, decision and consequences. Records are not edited after they are accepted, except to mark them superseded; a changed decision gets a new record.

## Records

| No. | Decision | Date |
| --- | --- | --- |
| [gdgoc-web 0025](https://github.com/gdgoc-ipb-university/gdgoc-web/blob/main/docs/decisions/0025-backend-on-elysia-bun-postgres.md) | The backend moves off Convex to Elysia on Bun with Postgres, in this repository, switched in one rehearsed night | 2026-12-10 |
