// Local Wikipedia clickstream: one DuckDB file per language with every month,
// extended once a month, queried offline. The DuckDB driver is never imported
// here; callers inject a connection or the DuckDBInstance class.
export { ArticleTitle } from './clickstream/ArticleTitle.mjs'
export { ClickstreamDatabase } from './clickstream/ClickstreamDatabase.mjs'
export { ClickstreamQuery } from './clickstream/ClickstreamQuery.mjs'
export { ClickstreamHealth } from './clickstream/ClickstreamHealth.mjs'
