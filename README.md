# web-clickstream-toolkit

[![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

**Version:** 0.1.0

FlowMCP add-on for the **Wikipedia clickstream**: for every article of a Wikipedia
language edition and every month, where its readers came from (search engines,
other websites, links in other articles, no referrer) and which article they
opened next. Wikimedia publishes one file per language and month; this toolkit
downloads them, turns each month into one Parquet file and answers questions
offline, without a server and without rate limits.

## Runtime category

**Local files** (like `web-cc-toolkit`). The toolkit never imports the DuckDB
driver; the caller opens DuckDB and passes the connection in. In FlowMCP the
schema declares `requiredLibraries: [ '@duckdb/node-api', 'web-clickstream-toolkit' ]`
and the CLI injects both.

## Install

```bash
npm install github:FlowMCP/web-clickstream-toolkit
```

`@duckdb/node-api` (1.3 or newer) is an optional peer dependency: only the caller
that opens DuckDB needs it. The toolkit itself has no dependencies.

## Data layout

| Place | Content |
|-------|---------|
| raw folder (an external drive) | `<lang>/clickstream-<lang>wiki-<YYYY-MM>.tsv.gz`, as published |
| Parquet folder (same drive) | `<lang>/<YYYY-MM>.parquet`, `<lang>/summary/<YYYY>.parquet` and `<lang>/manifest.json` |
| spill folder (same drive) | DuckDB temporary files during the conversion |

One Parquet file per language and month, columns `month, lang, prev, curr, type, n`,
sorted by the requested article (`curr`) and compressed with zstd. Because of the
sort order a lookup of one article reads a single row group. A new month is one
more file; a new language is one more folder. 

A **year file** (`summary/<YYYY>.parquet`) sums the month files of one year per article
and month, split by source, sorted by article and month. A history over all years
then reads one file per year instead of one per month: measured on German, a
history over 109 month files took 5 to 15 seconds on a busy machine. The months a
year file covers are written into its Parquet key-value metadata (`months`);
`articleHistory` reads a month from the year file only when the year file says it
covers it, otherwise from the month file, so a late year file never hides a month.

The manifest of a language records, per month, rows, clicks, articles, clicks by
type and by source, the source file and its size, and when it was converted; per
year the months, rows and clicks of the year file.

Sizes for German (`de`, November 2017 to November 2026, 109 months): 7.6 GB of raw
files, 5.7 GB of month files; 607 million rows and 75.6 billion clicks in total. One
month has 4.6 to 6.6 million rows and 1.2 to 1.6 million articles; converting it took
22 seconds to 8 minutes, depending on the load of the machine (median 43 seconds).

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

## Convert

```bash
CLICKSTREAM_DUCK_MODULE=/path/node_modules/@duckdb/node-api/lib/index.js \
CLICKSTREAM_LANGS=de CLICKSTREAM_MONTHS=all \
CLICKSTREAM_RAW_DIR=/Volumes/<drive>/data/wikimedia-clickstream/raw \
CLICKSTREAM_PARQUET_DIR=/Volumes/<drive>/data/wikimedia-clickstream/parquet \
CLICKSTREAM_TEMP=/Volumes/<drive>/data/wikimedia-clickstream/scratch \
CLICKSTREAM_MEMORY_LIMIT=1GB CLICKSTREAM_THREADS=2 \
CLICKSTREAM_ROW_GROUP_SIZE=122880 CLICKSTREAM_PAUSE_SECONDS=5 \
taskpolicy -c background nice -n 19 node scripts/convert-months.mjs
```

One month at a time. Each month is read twice from the gzip file (once counted,
once written), written as `<YYYY-MM>.parquet.part`, counted again and only renamed
when rows, clicks and articles match. Lines with a wrong number of fields, empty
fields or an unknown type stop the conversion; nothing is skipped. Then every year
whose months changed gets a new year file, checked against the recorded articles
and clicks of its months. After a stop the same command continues: months and
years already in the manifest are skipped.

## Query

Every method takes an open connection (dependency injection). Open DuckDB so that
it may read the Parquet folder and nothing else:

```js
import { DuckDBInstance } from '@duckdb/node-api'
import { ClickstreamQuery } from 'web-clickstream-toolkit'

const instance = await DuckDBInstance.create( ':memory:' )
const connection = await instance.connect()
await connection.run( `SET allowed_directories = [ '${folder}/' ]` )
await connection.run( 'SET enable_external_access = false; SET lock_configuration = true' )

await ClickstreamQuery.articleSources( { connection, folder, lang: 'de', month: 'latest', title: 'Berliner Mauer', limit: 20 } )
await ClickstreamQuery.articleHistory( { connection, folder, lang: 'de', title: 'Berliner Mauer', from: 'first', to: 'latest' } )
await ClickstreamQuery.nextArticles( { connection, folder, lang: 'de', month: '2026-11', title: 'https://de.wikipedia.org/wiki/Berliner_Mauer', limit: 20 } )
await ClickstreamQuery.months( { connection, folder, lang: 'de' } )
```

| Method | Answers |
|--------|---------|
| `articleSources` | readers of one article in one month by source, with percentages, and the articles that sent most readers |
| `articleHistory` | readers of one article per month by source over a range of months, as a compact table, with a summary; reads year files where they cover the months (`readFrom` tells how many files of each kind) |
| `nextArticles` | where the readers of one article went next in one month, and which share clicked on at all |
| `months` | the loaded months of a language |

Sources: `search` (search engines), `externalSites` (other websites), `noReferrer`
(no referrer: typed, bookmarks, apps, unknown bots), `wikimediaProjects`, `other`,
`wikipediaLinks` (a link in another article) and `wikipediaOther` (from another
article without a link). A title may be given with spaces or as a Wikipedia URL;
a title that is not found returns `{ found: false, missing: 'article', suggestions }`
with up to five titles that start with it in any case.

## Health

```js
import { ClickstreamHealth } from 'web-clickstream-toolkit'

const report = ClickstreamHealth.check( { folder, staleAfterDays: 40, nowMs: Date.now() } )
// { status: 'green' | 'red', situation, warnings, folder, newestMonth, dataAgeDays, languages: [ ... ] }
```

`driveMissing` means the folder is a link whose target is gone: the external drive
is not connected. `yearFiles` in the warnings means a year file is missing or
behind its months: run the conversion again. The report names the folder, never the full path.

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
`CS-BUILD-*`, `CS-HEALTH-*`, `CS-SCRIPT-*`, `CS-DOWNLOAD-*`.

## Tests

```bash
npm test                   # unit tests, node --test, no dependencies
npm run test:coverage:src  # with coverage (>= 80 % enforced)
CLICKSTREAM_DUCK_MODULE=/path/node_modules/@duckdb/node-api/lib/index.js npm run test:duck   # real DuckDB, tiny months
```

## License

MIT
