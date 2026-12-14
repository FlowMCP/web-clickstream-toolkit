// Integration check with a real DuckDB: build a database from two tiny raw months,
// then query it the way the FlowMCP schema opens it (read-only, file access off,
// configuration locked, through a linked folder) and run the health check.
//
//   CLICKSTREAM_DUCK_MODULE=/path/node_modules/@duckdb/node-api/lib/index.js npm run test:duck
//
// Tests run from the repository root; the workspace is git-ignored.

import { strict as assert } from 'node:assert'
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { ClickstreamDatabase, ClickstreamHealth, ClickstreamQuery } from '../../src/index.mjs'


const modulePath = process.env[ 'CLICKSTREAM_DUCK_MODULE' ]
if( modulePath === undefined || modulePath.length === 0 ) {
    throw new Error( 'CLICKSTREAM_DUCK_MODULE is required (path to @duckdb/node-api lib/index.js)' )
}
const { DuckDBInstance } = await import( modulePath )

// Every run gets its own folder, so the database always starts empty and nothing is deleted.
const home = join( process.cwd(), '.test-home', 'duck', new Date().toISOString().replaceAll( ':', '-' ) )
const raw = join( home, 'raw', 'de' )
const data = join( home, 'data' )
const link = join( home, 'resources-link' )
const file = join( data, 'clickstream-de.duckdb' )
mkdirSync( raw, { recursive: true } )
mkdirSync( data, { recursive: true } )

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

const builder = await DuckDBInstance.create( file )
const buildConnection = await builder.connect()
await buildConnection.run( "SET threads = 1; SET memory_limit = '256MB'" )
const prepared = await ClickstreamDatabase.prepare( { connection: buildConnection, lang: 'de' } )
assert.equal( prepared.created, true )
const results = await Object.keys( MONTHS )
    .reduce( ( chain, month ) => chain.then( async ( list ) => {
        const name = `clickstream-dewiki-${month}.tsv.gz`
        const result = await ClickstreamDatabase.appendMonth( {
            connection: buildConnection,
            source: join( raw, name ),
            month,
            note: { sourceFile: name, sourceBytes: 100, toolkitVersion: 'test' }
        } )

        return list.concat( [ result ] )
    } ), Promise.resolve( [] ) )
assert.deepEqual( results.map( ( result ) => [ result.month, result.rows, result.clicks, result.articles, result.newArticles ] ), [
    [ '2026-10', 6, 815, 4, 4 ],
    [ '2026-11', 6, 1341, 4, 2 ]
] )
console.log( 'append   ok', JSON.stringify( results ) )

const again = await ClickstreamDatabase.appendMonth( {
    connection: buildConnection, source: join( raw, 'clickstream-dewiki-2026-11.tsv.gz' ), month: '2026-11',
    note: { sourceFile: 'x', sourceBytes: 1, toolkitVersion: 'test' }
} )
    .then( () => 'accepted' )
    .catch( ( error ) => error.message )
assert.match( again, /CS-DB-004/ )
console.log( 'twice    ok (a month is added only once)' )

const sorted = await ClickstreamDatabase.sortArticles( { connection: buildConnection } )
assert.equal( sorted.articles, 6 )
const check = await ClickstreamDatabase.verify( { connection: buildConnection } )
assert.deepEqual( check, { articles: 6, duplicateTitles: 0, months: 2, first: '2026-10', last: '2026-11', rows: 12, clicks: 2156, mismatches: [], ok: true } )
const reopened = await ClickstreamDatabase.prepare( { connection: buildConnection, lang: 'de' } )
assert.equal( reopened.created, false )
await assert.rejects( ClickstreamDatabase.prepare( { connection: buildConnection, lang: 'en' } ), /CS-DB-003/ )
console.log( 'verify   ok', JSON.stringify( check ) )
buildConnection.closeSync()
builder.closeSync()

symlinkSync( data, link )

// Open the way the schema does: read-only, no file access, configuration locked.
const instance = await DuckDBInstance.create( join( link, 'clickstream-de.duckdb' ), { access_mode: 'READ_ONLY' } )
const connection = await instance.connect()
await connection.run( "SET threads = 1; SET memory_limit = '256MB'; SET enable_external_access = false; SET lock_configuration = true" )

const sources = await ClickstreamQuery.articleSources( { connection, lang: 'de', month: 'latest', title: 'Berliner Mauer', limit: 5 } )
assert.equal( sources.month, '2026-11' )
assert.equal( sources.total, 1100 )
assert.equal( sources.sources.search.clicks, 900 )
assert.deepEqual( sources.referringArticles.top, [ { article: 'DDR', type: 'link', clicks: 200, percent: 18.2 } ] )
console.log( 'sources  ok', JSON.stringify( sources.sources.search ) )

const quoted = await ClickstreamQuery.articleSources( { connection, lang: 'de', month: '2026-10', title: '"Weird Al" Yankovic', limit: 5 } )
assert.equal( quoted.total, 40 )
const backslash = await ClickstreamQuery.articleSources( { connection, lang: 'de', month: '2026-10', title: 'C:\\Programme', limit: 5 } )
assert.equal( backslash.total, 15 )
console.log( 'titles   ok', quoted.title, backslash.title )

const history = await ClickstreamQuery.articleHistory( { connection, lang: 'de', title: 'Berliner_Mauer', from: 'first', to: 'latest' } )
assert.deepEqual( history.rows.map( ( row ) => [ row[ 0 ], row[ 1 ], row[ 2 ], row[ 4 ], row[ 7 ] ] ), [ [ '2026-10', 700, 500, 80, 120 ], [ '2026-11', 1100, 900, 0, 200 ] ] )
console.log( 'history  ok', JSON.stringify( history.summary ) )

const next = await ClickstreamQuery.nextArticles( { connection, lang: 'de', month: '2026-11', title: 'Berliner Mauer', limit: 2 } )
assert.equal( next.views, 1100 )
assert.equal( next.clicksOut, 211 )
assert.equal( next.targetCount, 3 )
assert.deepEqual( next.next.map( ( row ) => row.article ), [ 'DDR', 'Mauerfall' ] )
console.log( 'next     ok', next.clickThroughPercent, '%' )

const missing = await ClickstreamQuery.articleSources( { connection, lang: 'de', month: '2026-11', title: 'Berliner mauer', limit: 5 } )
assert.equal( missing.missing, 'article' )
assert.equal( missing.suggestions[ 0 ].title, 'Berliner_Mauer' )
const quiet = await ClickstreamQuery.articleSources( { connection, lang: 'de', month: '2026-11', title: 'C:\\Programme', limit: 5 } )
assert.equal( quiet.missing, 'article' )
console.log( 'suggest  ok', JSON.stringify( missing.suggestions ) )

const blocked = await connection.runAndReadAll( `SELECT * FROM read_csv( '${join( raw, 'clickstream-dewiki-2026-10.tsv.gz' )}' )` )
    .then( () => false )
    .catch( ( error ) => /Permission Error/.test( error.message ) )
assert.equal( blocked, true )
const unlocked = await connection.run( 'SET enable_external_access = true' )
    .then( () => false )
    .catch( () => true )
assert.equal( unlocked, true )
console.log( 'locked   ok (no file outside the database, configuration fixed)' )

// The health check opens the file read-only as well and still reads it.
const health = await ClickstreamHealth.check( { DuckDBInstance, folder: link, staleAfterDays: 40, nowMs: Date.parse( '2026-12-14T00:00:00Z' ) } )
assert.equal( health.status, 'green' )
assert.deepEqual( health.warnings, [] )
assert.deepEqual( health.languages[ 0 ].lastMonth, { rows: 6, clicks: 1341, articles: 4 } )
console.log( 'health   ok', JSON.stringify( health.languages[ 0 ] ) )
connection.closeSync()
instance.closeSync()

// A database of another language is not mixed in.
renameSync( file, join( data, 'clickstream-en.duckdb' ) )
const swapped = await ClickstreamHealth.check( { DuckDBInstance, folder: link, staleAfterDays: 40, nowMs: Date.parse( '2026-12-14T00:00:00Z' ) } )
renameSync( join( data, 'clickstream-en.duckdb' ), file )
assert.equal( swapped.situation, 'unreadable' )
assert.deepEqual( swapped.unreadable, [ { lang: 'en', reason: 'mismatch' } ] )
console.log( 'mismatch ok' )
console.log( 'READY' )
