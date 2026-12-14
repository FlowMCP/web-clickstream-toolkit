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
| CS-QUERY-002 | folder is not an absolute path |
| CS-QUERY-003 | the URL points to another language than `lang` |
| CS-QUERY-004 | `from` lies after `to` |
| CS-QUERY-005 | limit outside 1..500 |

## Conversion — `CS-BUILD-*` (`ClickstreamConverter`)

| Code | Meaning |
|------|---------|
| CS-BUILD-001 | connection is not an open DuckDB connection |
| CS-BUILD-002 | source is not a file path |
| CS-BUILD-003 | target is not a file path |
| CS-BUILD-004 | rowGroupSize outside 1000..1000000 |
| CS-BUILD-005 | source holds no rows |
| CS-BUILD-006 | rows with an empty field |
| CS-BUILD-007 | rows with a type other than `link`, `external`, `other` |
| CS-BUILD-008 | the written file does not match the source (rows, clicks or articles) |
| CS-BUILD-009 | year is not `YYYY` |
| CS-BUILD-010 | sources and months of a year file are not lists of the same, non-zero length |
| CS-BUILD-011 | a month does not belong to the year of the year file |
| CS-BUILD-012 | expected is not `{ rows, clicks }` as integers |
| CS-BUILD-013 | the year file does not match its months (rows, clicks or months) |

A line with a wrong number of fields stops the conversion with DuckDB's own
error message; no line is ever skipped.

## Health — `CS-HEALTH-*` (`ClickstreamHealth`)

| Code | Meaning |
|------|---------|
| CS-HEALTH-001 | folder is not an absolute path |
| CS-HEALTH-002 | staleAfterDays is not an integer >= 1 |
| CS-HEALTH-003 | nowMs is not a timestamp |

Situations of a red report: `folderMissing` (the folder or link does not exist),
`driveMissing` (the link exists but its target is gone: the external drive is not
connected), `notAFolder`, `noData` (no `<lang>/<YYYY-MM>.parquet` file). Warnings of
a green report: `stale` (newest month older than `staleAfterDays` after its end),
`gaps` (months missing between the first and the last), `unverified` (a file
without an entry in the manifest of its language), `yearFiles` (a year whose year
file is missing or does not cover exactly the months of that year).

## Scripts — `CS-SCRIPT-*` and `CS-DOWNLOAD-*`

| Code | Meaning |
|------|---------|
| CS-SCRIPT-001 | a required environment variable is missing |
| CS-SCRIPT-002 | CLICKSTREAM_MEMORY_LIMIT is not like `1GB` or `512MB` |
| CS-SCRIPT-003 | threads, row group size or pause is not a whole number |
| CS-SCRIPT-004 | no raw folder for a language (download first) |
| CS-SCRIPT-005 | a requested month has no raw file |
| CS-SCRIPT-006 | the DuckDB module cannot be loaded |
| CS-DOWNLOAD-001 | a required environment variable is missing |
| CS-DOWNLOAD-002 | CLICKSTREAM_FROM or CLICKSTREAM_TO has the wrong form |
| CS-DOWNLOAD-003 | a language code is not valid |
| CS-DOWNLOAD-004 | the month index of dumps.wikimedia.org is not readable |
| CS-DOWNLOAD-005 | the server answered a file with something other than 200 or 404 |
| CS-DOWNLOAD-006 | a downloaded file does not have the size the server announced |
| CS-DOWNLOAD-007 | CLICKSTREAM_RATE is not a number with an optional K, M or G |
