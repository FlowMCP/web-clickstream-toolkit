// Integration check with a real DuckDB: convert two tiny months, then query them
// through a linked folder with file access locked to that folder, the way the
// FlowMCP schema opens it.
//
//   CLICKSTREAM_DUCK_MODULE=/path/node_modules/@duckdb/node-api/lib/index.js npm run test:duck
//
// Tests run from the repository root; the workspace is git-ignored.

import { strict as assert } from 'node:assert'
import { lstatSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { ClickstreamConverter, ClickstreamHealth, ClickstreamQuery } from '../../src/index.mjs'


const modulePath = process.env[ 'CLICKSTREAM_DUCK_MODULE' ]
if( modulePath === undefined || modulePath.length === 0 ) {
    throw new Error( 'CLICKSTREAM_DUCK_MODULE is required (path to @duckdb/node-api lib/index.js)' )
}
const { DuckDBInstance } = await import( modulePath )

const home = join( process.cwd(), '.test-home', 'duck' )
const raw = join( home, 'raw', 'de' )
const parquet = join( home, 'parquet' )
const link = join( home, 'resources-link' )
mkdirSync( raw, { recursive: true } )
mkdirSync( join( parquet, 'de' ), { recursive: true } )

const MONTHS = {
    '2026-10': [
        [ 'other-search', 'Berliner_Mauer', 'external', 500 ],
        [ 'Mauerfall', 'Berliner_Mauer', 'link', 120 ],
        [ 'other-empty', 'Berliner_Mauer', 'external', 80 ],
        [ 'Berliner_Mauer', 'Mauerfall', 'link', 60 ],
        [ 'other-search', '"Weird_Al"_Yankovic', 'external', 40 ],
        [ 'other-search', 'C:\\Programme', 'external', 15 ]
    ],
    '2026-11': [
        [ 'other-search', 'Berliner_Mauer', 'external', 900 ],
        [ 'DDR', 'Berliner_Mauer', 'link', 200 ],
        [ 'Berliner_Mauer', 'DDR', 'link', 150 ],
        [ 'Berliner_Mauer', 'Mauerfall', 'link', 50 ],
        [ 'Berliner_Mauer', 'Grenze', 'other', 11 ],
        [ 'other-internal', 'DDR', 'external', 30 ]
    ]
}

Object.entries( MONTHS )
    .forEach( ( [ month, lines ] ) => {
        const text = lines.map( ( fields ) => fields.join( '\t' ) ).join( '\n' ) + '\n'
        writeFileSync( join( raw, `clickstream-dewiki-${month}.tsv.gz` ), gzipSync( text ) )
    } )

const builder = await DuckDBInstance.create( ':memory:' )
const buildConnection = await builder.connect()
await buildConnection.run( "SET threads = 1; SET memory_limit = '256MB'" )
const results = await Object.keys( MONTHS )
    .reduce( ( chain, month ) => chain.then( async ( list ) => {
        const result = await ClickstreamConverter.convertMonth( {
            connection: buildConnection,
            source: join( raw, `clickstream-dewiki-${month}.tsv.gz` ),
            target: join( parquet, 'de', `${month}.parquet` ),
            lang: 'de',
            month,
            rowGroupSize: 1000
        } )

        return list.concat( [ result ] )
    } ), Promise.resolve( [] ) )
const summaryFolder = join( parquet, 'de', 'summary' )
mkdirSync( summaryFolder, { recursive: true } )
const buildYear = async ( { months, buildWith } ) => {
    const picked = results.filter( ( result ) => months.includes( result.month ) )
    const summary = await ClickstreamConverter.summarizeYear( {
        connection: buildWith,
        sources: months.map( ( month ) => join( parquet, 'de', `${month}.parquet` ) ),
        target: join( summaryFolder, '2026.parquet' ),
        lang: 'de',
        year: '2026',
        months,
        rowGroupSize: 1000,
        expected: picked.reduce( ( sum, result ) => ( { rows: sum.rows + result.articles, clicks: sum.clicks + result.clicks } ), { rows: 0, clicks: 0 } )
    } )

    return summary
}
const partial = await buildYear( { months: [ '2026-10' ], buildWith: buildConnection } )
console.log( 'year     ok (partial)', JSON.stringify( partial ) )

buildConnection.closeSync()
builder.closeSync()

assert.equal( results[ 0 ].rows, 6 )
assert.equal( results[ 0 ].clicks, 815 )
assert.equal( results[ 0 ].bySource.search, 555 )
assert.equal( results[ 1 ].byType.other, 11 )
console.log( 'convert  ok', JSON.stringify( results.map( ( result ) => [ result.month, result.rows, result.clicks, result.articles ] ) ) )

const linkThere = ( () => { try { lstatSync( link ); return true } catch( error ) { return false } } )()
if( !linkThere ) { symlinkSync( parquet, link ) }

// Open the way the schema does: only the linked folder may be read, then lock.
const instance = await DuckDBInstance.create( ':memory:' )
const connection = await instance.connect()
await connection.run( "SET threads = 1; SET memory_limit = '256MB'" )
await connection.run( `SET allowed_directories = [ '${link}/' ]` )
await connection.run( 'SET enable_external_access = false; SET lock_configuration = true' )

const sources = await ClickstreamQuery.articleSources( { connection, folder: link, lang: 'de', month: 'latest', title: 'Berliner Mauer', limit: 5 } )
assert.equal( sources.month, '2026-11' )
assert.equal( sources.total, 1100 )
assert.equal( sources.sources.search.clicks, 900 )
assert.equal( sources.referringArticles.top[ 0 ].article, 'DDR' )
console.log( 'sources  ok', JSON.stringify( sources.sources.search ) )

const quoted = await ClickstreamQuery.articleSources( { connection, folder: link, lang: 'de', month: '2026-10', title: '"Weird Al" Yankovic', limit: 5 } )
assert.equal( quoted.total, 40 )
const backslash = await ClickstreamQuery.articleSources( { connection, folder: link, lang: 'de', month: '2026-10', title: 'C:\\Programme', limit: 5 } )
assert.equal( backslash.total, 15 )
console.log( 'titles   ok', quoted.title, backslash.title )

const history = await ClickstreamQuery.articleHistory( { connection, folder: link, lang: 'de', title: 'Berliner_Mauer', from: 'first', to: 'latest' } )
assert.deepEqual( history.rows.map( ( row ) => [ row[ 0 ], row[ 1 ], row[ 2 ] ] ), [ [ '2026-10', 700, 500 ], [ '2026-11', 1100, 900 ] ] )
assert.deepEqual( history.readFrom, { yearFiles: 1, monthFiles: 1 } )
console.log( 'history  ok', JSON.stringify( history.summary ) )

const rebuilder = await DuckDBInstance.create( ':memory:' )
const rebuildConnection = await rebuilder.connect()
await rebuildConnection.run( "SET threads = 1; SET memory_limit = '256MB'" )
const full = await buildYear( { months: [ '2026-10', '2026-11' ], buildWith: rebuildConnection } )
rebuildConnection.closeSync()
rebuilder.closeSync()
const fromYear = await ClickstreamQuery.articleHistory( { connection, folder: link, lang: 'de', title: 'Berliner_Mauer', from: 'first', to: 'latest' } )
assert.deepEqual( fromYear.rows, history.rows )
assert.deepEqual( fromYear.readFrom, { yearFiles: 1, monthFiles: 0 } )
console.log( 'year     ok (full)', JSON.stringify( full ), 'same rows as the mixed read' )

const next = await ClickstreamQuery.nextArticles( { connection, folder: link, lang: 'de', month: '2026-11', title: 'Berliner Mauer', limit: 2 } )
assert.equal( next.clicksOut, 211 )
assert.equal( next.targetCount, 3 )
assert.deepEqual( next.next.map( ( row ) => row.article ), [ 'DDR', 'Mauerfall' ] )
console.log( 'next     ok', next.clickThroughPercent, '%' )

const missing = await ClickstreamQuery.articleSources( { connection, folder: link, lang: 'de', month: '2026-11', title: 'Berliner mauer', limit: 5 } )
assert.equal( missing.missing, 'article' )
assert.equal( missing.suggestions[ 0 ].title, 'Berliner_Mauer' )
console.log( 'suggest  ok', JSON.stringify( missing.suggestions ) )

const blocked = await connection.runAndReadAll( `SELECT * FROM read_csv( '${join( raw, 'clickstream-dewiki-2026-10.tsv.gz' )}' )` )
    .then( () => false )
    .catch( ( error ) => /Permission Error/.test( error.message ) )
assert.equal( blocked, true )
console.log( 'locked   ok (raw folder outside the link is refused)' )
connection.closeSync()
instance.closeSync()

const health = ClickstreamHealth.check( { folder: link, staleAfterDays: 40, nowMs: Date.parse( '2026-12-14T00:00:00Z' ) } )
assert.equal( health.status, 'green' )
// No manifest in this test: months and the year file are reported as not recorded.
assert.deepEqual( health.warnings, [ 'unverified', 'yearFiles' ] )
assert.equal( health.languages[ 0 ].yearFiles, 1 )
console.log( 'health   ok', JSON.stringify( health.languages[ 0 ] ) )
console.log( 'READY' )
