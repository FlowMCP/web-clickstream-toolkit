# Changelog

All notable changes to this project are documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-14

One DuckDB file per language instead of Parquet files.

### Added
- `ClickstreamDatabase` — `prepare`, `appendMonth`, `sortArticles`, `verify`: one
  database per language with every title once (`articles`), the clicks as numbers
  (`clicks`, sorted by month, then article) and the checked months (`months`).
  A month is read from its raw file, counted, appended and counted again inside
  one transaction.
- `scripts/build-database.mjs` — builds the file and adds new months; the same
  command for the first build and the monthly update.
- Health reports files that cannot be opened (`unreadable`: `busy`, `layout`,
  `mismatch`, `broken`) without passing a path on.

### Changed
- `ClickstreamQuery` takes a connection to the language database; the `folder`
  argument is gone (`CS-QUERY-002` retired). New codes `CS-QUERY-006..008`.
- `ClickstreamHealth.check` is async and takes the `DuckDBInstance` class; the
  situation `driveMissing` is now `targetMissing`.
- `articleHistory` no longer returns `readFrom`.

### Removed
- `ClickstreamConverter`, `scripts/convert-months.mjs`, year files and the
  manifest (`CS-BUILD-*`), replaced by the database.

## [0.1.0] - 2026-12-14

Initial release.

### Added
- `scripts/download-months.sh` — downloads the monthly clickstream files of one
  or more languages from dumps.wikimedia.org, resumable, every size checked.
- `ClickstreamConverter` and `scripts/convert-months.mjs` — one Parquet file per
  language and month, sorted by article, checked against the source by rows,
  clicks and articles, recorded in a manifest per language.
- `ClickstreamConverter.summarizeYear` — one year file per language and year
  (article × month, clicks by source), covered months in the Parquet metadata;
  built by the conversion script for every year whose months changed.
- `ClickstreamQuery` — `articleSources`, `articleHistory`, `nextArticles`, `months`.
- `ClickstreamHealth` — folder, drive, languages, months, gaps, age, year files.
- `ArticleTitle` — titles and Wikipedia URLs to the clickstream form.
