# Changelog

All notable changes to this project are documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
