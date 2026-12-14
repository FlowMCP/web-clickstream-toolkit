# Error Codes

Every error thrown by the toolkit starts with its code. Health problems are never
thrown: `ClickstreamHealth.check` returns a red report with a `situation` instead,
and a missing language, month or article is not an error either: the query
methods return `{ found: false, missing: 'language' | 'month' | 'article', ... }`.

## Input — `CS-TITLE-*` (`ArticleTitle`)

| Code | Meaning |
|------|---------|
| CS-TITLE-001 | title is not a non-empty string |
| CS-TITLE-002 | input longer than 2048 characters |
| CS-TITLE-003 | input holds no article title |
| CS-TITLE-004 | title contains a character Wikipedia does not allow (`# < > [ ] \| { }`, control characters) |
| CS-TITLE-005 | title longer than 255 bytes |
| CS-TITLE-006 | lang is not a plain Wikipedia language code such as `de` or `en` |
| CS-TITLE-007 | month is not `YYYY-MM` |
| CS-TITLE-008 | URL is not a Wikipedia article address |
| CS-TITLE-009 | URL holds a broken percent encoding |

## Queries — `CS-QUERY-*` (`ClickstreamQuery`)

| Code | Meaning |
|------|---------|
| CS-QUERY-001 | connection is not an open DuckDB connection |
| CS-QUERY-002 | retired in 0.2.0 (the queries no longer take a folder) |
| CS-QUERY-003 | the URL points to another language than `lang` |
| CS-QUERY-004 | `from` lies after `to` |
| CS-QUERY-005 | limit outside 1..500 |
| CS-QUERY-006 | the database holds another language than `lang` |
| CS-QUERY-007 | the database has another layout than this toolkit reads |
| CS-QUERY-008 | an id in the database is not a whole number |

## Database — `CS-DB-*` (`ClickstreamDatabase`)

| Code | Meaning |
|------|---------|
| CS-DB-001 | connection is not an open DuckDB connection |
| CS-DB-002 | source is not a file path |
| CS-DB-003 | the database holds another language |
| CS-DB-004 | the month is already in the database (a month is added once) |
| CS-DB-005 | source holds no rows |
| CS-DB-006 | rows with an empty field |
| CS-DB-007 | rows with a type other than `link`, `external`, `other` |
| CS-DB-008 | a pair has more clicks than the column holds (2,147,483,647) |
| CS-DB-009 | the month in the database does not match the source (rows, clicks or articles); nothing of the month is kept |
| CS-DB-010 | sorting the article table changed the number of articles; nothing is changed |
| CS-DB-011 | note is not `{ sourceFile, sourceBytes, toolkitVersion }` |
| CS-DB-012 | the database has another layout than this toolkit writes |

A line with a wrong number of fields stops the month with DuckDB's own error
message; no line is ever skipped. The `CS-BUILD-*` codes of 0.1.0 (Parquet
conversion) are retired with the conversion.

## Health — `CS-HEALTH-*` (`ClickstreamHealth`)

| Code | Meaning |
|------|---------|
| CS-HEALTH-001 | folder is not an absolute path |
| CS-HEALTH-002 | staleAfterDays is not an integer >= 1 |
| CS-HEALTH-003 | nowMs is not a timestamp |
| CS-HEALTH-004 | DuckDBInstance is not the DuckDBInstance class of `@duckdb/node-api` |

Situations of a red report: `folderMissing` (the folder or link does not exist),
`targetMissing` (the link exists but its target is gone), `notAFolder`, `noData`
(no `clickstream-<lang>.duckdb` file, or no month in it), `unreadable` (every
file failed to open, see `unreadable[]`). Warnings of a green report: `stale`
(newest month older than `staleAfterDays` after its end), `gaps` (months missing
between the first and the last), `unreadable` (at least one language file failed
to open). Reasons in `unreadable[]`: `busy` (another process writes the file, for
example the monthly update), `layout` (built by another toolkit version),
`mismatch` (the file holds another language than its name says), `broken`.

## Scripts — `CS-SCRIPT-*` and `CS-DOWNLOAD-*`

| Code | Meaning |
|------|---------|
| CS-SCRIPT-001 | a required environment variable is missing |
| CS-SCRIPT-002 | CLICKSTREAM_MEMORY_LIMIT is not like `1GB` or `512MB` |
| CS-SCRIPT-003 | threads or pause is not a whole number |
| CS-SCRIPT-004 | no raw folder for a language (download first) |
| CS-SCRIPT-005 | a requested month has no raw file |
| CS-SCRIPT-006 | the DuckDB module cannot be loaded |
| CS-SCRIPT-007 | the database failed its final count after a build |
| CS-DOWNLOAD-001 | a required environment variable is missing |
| CS-DOWNLOAD-002 | CLICKSTREAM_FROM or CLICKSTREAM_TO has the wrong form |
| CS-DOWNLOAD-003 | a language code is not valid |
| CS-DOWNLOAD-004 | the month index of dumps.wikimedia.org is not readable |
| CS-DOWNLOAD-005 | the server answered a file with something other than 200 or 404 |
| CS-DOWNLOAD-006 | a downloaded file does not have the size the server announced |
| CS-DOWNLOAD-007 | CLICKSTREAM_RATE is not a number with an optional K, M or G |
