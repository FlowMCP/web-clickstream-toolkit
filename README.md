# web-clickstream-toolkit

[![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

**Version:** 0.2.0

FlowMCP add-on for the **Wikipedia clickstream**: for every article of a Wikipedia
language edition and every month, where its readers came from (search engines,
other websites, links in other articles, no referrer) and which article they
opened next. Wikimedia publishes one file per language and month; this toolkit
downloads them, adds every month to **one DuckDB file per language** and answers
questions offline, without a server and without rate limits.

## Runtime category

**Local database** (like `web-cc-toolkit`). The toolkit never imports the DuckDB
driver; the caller opens DuckDB and passes the connection (or the `DuckDBInstance`
class) in. In FlowMCP the schema declares
`requiredLibraries: [ '@duckdb/node-api', 'web-clickstream-toolkit' ]` and the CLI
injects both.

## Install

```bash
npm install github:FlowMCP/web-clickstream-toolkit
```

`@duckdb/node-api` (1.3 or newer) is an optional peer dependency: only the caller
that opens DuckDB needs it. The toolkit itself has no dependencies.

## Data layout

| Place | Content |
|-------|---------|
| raw folder (an external drive is fine) | `<lang>/clickstream-<lang>wiki-<YYYY-MM>.tsv.gz`, as published |
| data folder | `clickstream-<lang>.duckdb`, one file per language with every month |
| spill folder | DuckDB temporary files while a month is added |

The database stores every title once and the clicks as numbers only:

| Table | Columns | Content |
|-------|---------|---------|
| `articles` | `id, title` | every title that appeared in any month, once, sorted by title |
| `sources` | `id, name` | the five referrers that are no article: `-1 other-search`, `-2 other-external`, `-3 other-empty`, `-4 other-internal`, `-5 other-other` |
| `clicks` | `month, curr, prev, type, n` | one row per pair and month; `curr` and `prev` are ids, `prev` below zero is a source, `type` an enum (`link`, `external`, `other`) |
| `months` | `month, rows, clicks, articles, min_clicks, new_articles, source_file, source_bytes, toolkit_version, added_at` | every month that was added, with the counts it was checked against |
| `info` | `key, value` | `lang` and `layout` (the version of this structure) |

The clicks are appended **month by month** and sorted by article inside a month.
Every month is therefore one block of the file: a question about one month reads
that block only, a question about one article jumps to it inside every block, and
a new month is added at the end without rewriting the file. A language is one more
file.

Measured on German, year 2025 (12 months, 64.5 million rows): this structure takes
394 MB; the same year as zstd Parquet files took 619 MB (732 MB with a year summary),
as a flat table with the titles in every row about twice the Parquet size. Answers
from the year file: sources of one month 6 ms, history over all months 37 ms,
next articles in one month 146 ms. Sorting by article first instead of by month made
"next articles" 28 times slower (4 s) for a 10 % larger file.

The whole German database (November 2017 to November 2026, 109 months, 607 million
rows, 75.6 billion clicks, 2.9 million titles) is **3.57 GB**; the raw files are
7.6 GB. Building it took 86 minutes on a busy, throttled machine (20 to 90 seconds
per month). Query times on that file: opening it read-only 24 ms, sources of one
month 213 ms, history over all 109 months 128 ms, next articles in one month 159 ms,
a miss with suggestions 248 ms.

## Download

```bash
CLICKSTREAM_LANGS=de \
CLICKSTREAM_RAW_DIR=/Volumes/<drive>/data/wikimedia-clickstream/raw \
CLICKSTREAM_RATE=3M CLICKSTREAM_FROM=2017-11 CLICKSTREAM_TO=latest \
taskpolicy -c background nice -n 19 bash scripts/download-months.sh
```

The months come from the index of `dumps.wikimedia.org/other/clickstream/`.
Complete files are skipped, partial ones resumed, every size is checked against
the server. A month that was not published for a language is reported as
`ABSENT` (most languages start in August 2024; German, English, Spanish, Japanese
and Russian in November 2017).

## Build and extend the database

```bash
CLICKSTREAM_DUCK_MODULE=/path/node_modules/@duckdb/node-api/lib/index.js \
CLICKSTREAM_LANGS=de CLICKSTREAM_MONTHS=all \
CLICKSTREAM_RAW_DIR=/Volumes/<drive>/data/wikimedia-clickstream/raw \
CLICKSTREAM_DATA_DIR=$HOME/.flowmcp/data/wikimedia-clickstream \
CLICKSTREAM_TEMP=/Volumes/<drive>/data/wikimedia-clickstream/scratch/tmp \
CLICKSTREAM_MEMORY_LIMIT=1GB CLICKSTREAM_THREADS=2 CLICKSTREAM_PAUSE_SECONDS=5 \
taskpolicy -c background nice -n 19 node scripts/build-database.mjs
```

The first run builds the file, every later run adds the months it does not hold
yet; both are the same step. Per month, oldest first:

1. the raw file is read once into a temporary table and counted (rows, clicks,
   articles); empty fields, unknown types or a wrong number of fields stop the
   month, nothing is skipped;
2. inside one transaction the new titles get the next ids, the clicks are appended
   sorted by article, counted again and the month is recorded; when a count differs
   the transaction is rolled back and nothing of the month is kept;
3. the file is written to disk (`CHECKPOINT`), so a stop loses at most the month in
   progress; the same command continues.

At the end the article table is sorted by title (when titles were added) and the
whole file is counted once more against the recorded months (`VERIFY ... ok=true`).
While a month is added the file is locked: queries and the health check report it
as `busy` for those minutes.

## Query

Every method takes an open connection to the database of one language. Open it
read-only, with file access switched off and the configuration locked, so a query
can read this file and nothing else:

```js
import { DuckDBInstance } from '@duckdb/node-api'
import { ClickstreamQuery } from 'web-clickstream-toolkit'

const instance = await DuckDBInstance.create( `${folder}/clickstream-de.duckdb`, { access_mode: 'READ_ONLY' } )
const connection = await instance.connect()
await connection.run( 'SET enable_external_access = false; SET lock_configuration = true' )

await ClickstreamQuery.articleSources( { connection, lang: 'de', month: 'latest', title: 'Berliner Mauer', limit: 20 } )
await ClickstreamQuery.articleHistory( { connection, lang: 'de', title: 'Berliner Mauer', from: 'first', to: 'latest' } )
await ClickstreamQuery.nextArticles( { connection, lang: 'de', month: '2026-11', title: 'https://de.wikipedia.org/wiki/Berliner_Mauer', limit: 20 } )
await ClickstreamQuery.months( { connection, lang: 'de' } )
```

| Method | Answers |
|--------|---------|
| `articleSources` | readers of one article in one month by source, with percentages, and the articles that sent most readers |
| `articleHistory` | readers of one article per month by source over a range of months, as a compact table, with a summary |
| `nextArticles` | where the readers of one article went next in one month, and which share clicked on at all |
| `months` | the months the database holds; checks that the file holds `lang` and this layout |

Sources: `search` (search engines), `externalSites` (other websites), `noReferrer`
(no referrer: typed, bookmarks, apps, unknown bots), `wikimediaProjects`, `other`,
`wikipediaLinks` (a link in another article) and `wikipediaOther` (from another
article without a link). A title may be given with spaces or as a Wikipedia URL;
a title that is not found returns `{ found: false, missing: 'article', suggestions }`
with up to five titles of that month that start with it in any case.

## Health

```js
import { DuckDBInstance } from '@duckdb/node-api'
import { ClickstreamHealth } from 'web-clickstream-toolkit'

const report = await ClickstreamHealth.check( { DuckDBInstance, folder, staleAfterDays: 40, nowMs: Date.now() } )
// { status: 'green' | 'red', situation, warnings, folder, newestMonth, dataAgeDays, languages: [ ... ], unreadable: [ ... ] }
```

Every `clickstream-<lang>.duckdb` in the folder is opened read-only for a moment.
`targetMissing` means the folder is a link whose target is gone. A file that cannot
be opened is listed in `unreadable` with a reason (`busy` while a month is added,
`layout`, `mismatch`, `broken`). The report names the folder, never a path, and
never passes a DuckDB message on (those carry the full path).

## Reading the numbers

- Pairs with fewer than 10 clicks are removed by Wikimedia before publication (the
  documentation says "10 or fewer", but every German month from 2017 to 2026 holds
  pairs with exactly 10), so every total is a lower bound. A small article may be
  missing in a month.
- Requests for redirects are counted for the article they redirect to. An article
  that was renamed appears under its new title from the month of the rename.
- A language is not a country: German means the German Wikipedia, read in Germany,
  Austria, Switzerland and everywhere else.
- Requests by recognised spiders are excluded by Wikimedia; `noReferrer` still
  contains unidentified bots.

## Data policy & attribution

Clickstream data © Wikimedia Foundation, released under
[CC0](https://creativecommons.org/publicdomain/zero/1.0/). Source:
`https://dumps.wikimedia.org/other/clickstream/`; documentation:
`https://meta.wikimedia.org/wiki/Research:Wikipedia_clickstream`.

## Error codes

See [docs/error-codes.md](./docs/error-codes.md): `CS-TITLE-*`, `CS-QUERY-*`,
`CS-DB-*`, `CS-HEALTH-*`, `CS-SCRIPT-*`, `CS-DOWNLOAD-*`.

## Tests

```bash
npm test                   # unit tests, node --test, no dependencies
npm run test:coverage:src  # with coverage (>= 80 % enforced)
CLICKSTREAM_DUCK_MODULE=/path/node_modules/@duckdb/node-api/lib/index.js npm run test:duck   # real DuckDB: build from tiny raw months, query read-only, health
```

## License

MIT
