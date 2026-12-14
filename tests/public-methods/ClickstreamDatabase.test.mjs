import { describe, it } from 'node:test'
import { strict as assert } from 'node:assert'
import { ClickstreamDatabase } from '../../src/clickstream/ClickstreamDatabase.mjs'
import { createFakeConnection } from '../helpers/fake-connection.mjs'


const SOURCE_ROW = { rows: '4', clicks: '100', articles: '2', min_clicks: '10', max_clicks: '40', empty_fields: '0', unknown_types: '0' }
const WRITTEN_ROW = { rows: '4', clicks: '100', articles: '2' }
const NOTE = { sourceFile: 'clickstream-dewiki-2026-11.tsv.gz', sourceBytes: 1234, toolkitVersion: '0.2.0' }
const BASE = { source: '/raw/de/clickstream-dewiki-2026-11.tsv.gz', month: '2026-11', note: NOTE }

const sqlOf = ( { connection } ) => connection.statements.map( ( statement ) => statement.sql )

const counter = ( { values } ) => {
    const queue = values.slice()

    return () => [ { count: String( queue.length > 1 ? queue.shift() : queue[ 0 ] ) } ]
}

const appendConnection = ( { found = '0', source = SOURCE_ROW, written = WRITTEN_ROW, articles = [ 10, 11 ], failOn = null } = {} ) => createFakeConnection( {
    rules: [
        [ /AS found/, [ { found } ] ],
        [ /empty_fields/, [ source ] ],
        [ /count\(\*\) AS count FROM articles/, counter( { values: articles } ) ],
        [ /count\( DISTINCT curr \) AS articles FROM clicks/, [ written ] ]
    ],
    failOn
} )


describe( 'ClickstreamDatabase.prepare', () => {
    it( 'creates the type, the tables, the info rows and the five sources in an empty file', async () => {
        const connection = createFakeConnection( { rules: [ [ /duckdb_types/, [ { found: '0' } ] ], [ /FROM info/, [] ] ] } )
        const result = await ClickstreamDatabase.prepare( { connection, lang: 'de' } )
        assert.deepEqual( result, { lang: 'de', layout: '1', created: true } )
        const sql = sqlOf( { connection } )
        assert.ok( sql.some( ( text ) => /^CREATE TYPE link_type AS ENUM \( 'link', 'external', 'other' \)/.test( text ) ) )
        assert.ok( sql.some( ( text ) => /CREATE TABLE IF NOT EXISTS clicks \( month DATE NOT NULL, curr INTEGER NOT NULL, prev INTEGER NOT NULL, type link_type NOT NULL, n INTEGER NOT NULL \)/.test( text ) ) )
        assert.ok( sql.includes( "INSERT INTO info VALUES ( 'lang', 'de' ), ( 'layout', '1' )" ) )
        assert.ok( sql.some( ( text ) => /INSERT INTO sources VALUES \( -1, 'other-search' \).*\( -5, 'other-other' \)/.test( text ) ) )
    } )

    it( 'opens an existing file of the same language without writing info or sources', async () => {
        const connection = createFakeConnection( {
            rules: [ [ /duckdb_types/, [ { found: '1' } ] ], [ /FROM info/, [ { key: 'lang', value: 'de' }, { key: 'layout', value: '1' } ] ] ]
        } )
        const result = await ClickstreamDatabase.prepare( { connection, lang: 'de' } )
        assert.equal( result.created, false )
        const sql = sqlOf( { connection } )
        assert.ok( !sql.some( ( text ) => /CREATE TYPE|INSERT INTO/.test( text ) ) )
    } )

    it( 'refuses a file of another language or another layout', async () => {
        const english = createFakeConnection( { rules: [ [ /duckdb_types/, [ { found: '1' } ] ], [ /FROM info/, [ { key: 'lang', value: 'en' }, { key: 'layout', value: '1' } ] ] ] } )
        await assert.rejects( ClickstreamDatabase.prepare( { connection: english, lang: 'de' } ), /CS-DB-003: .*language en, not de/ )
        const older = createFakeConnection( { rules: [ [ /duckdb_types/, [ { found: '1' } ] ], [ /FROM info/, [ { key: 'lang', value: 'de' }, { key: 'layout', value: '0' } ] ] ] } )
        await assert.rejects( ClickstreamDatabase.prepare( { connection: older, lang: 'de' } ), /CS-DB-012/ )
    } )

    it( 'checks the connection and the language', async () => {
        await assert.rejects( ClickstreamDatabase.prepare( { connection: null, lang: 'de' } ), /CS-DB-001/ )
        await assert.rejects( ClickstreamDatabase.prepare( { connection: createFakeConnection(), lang: 'DE' } ), /CS-TITLE-006/ )
    } )
} )


describe( 'ClickstreamDatabase.appendMonth', () => {
    it( 'appends the month in one transaction and returns the checked counts', async () => {
        const connection = appendConnection()
        const result = await ClickstreamDatabase.appendMonth( Object.assign( { connection }, BASE ) )
        assert.deepEqual( result, { month: '2026-11', rows: 4, clicks: 100, articles: 2, minClicks: 10, newArticles: 1 } )
        const sql = sqlOf( { connection } )
        const at = ( pattern ) => sql.findIndex( ( text ) => pattern.test( text ) )
        assert.ok( at( /^CREATE OR REPLACE TEMP TABLE month_rows/ ) < at( /^BEGIN TRANSACTION/ ) )
        assert.ok( at( /^BEGIN TRANSACTION/ ) < at( /^\s*INSERT INTO articles/ ) )
        assert.ok( at( /^\s*INSERT INTO articles/ ) < at( /^\s*INSERT INTO clicks/ ) )
        assert.ok( at( /^\s*INSERT INTO months/ ) < at( /^COMMIT/ ) )
        assert.ok( at( /^COMMIT/ ) < at( /^DROP TABLE IF EXISTS month_rows/ ) )
        assert.match( sql[ at( /^\s*INSERT INTO clicks/ ) ], /SELECT DATE '2026-11-01', a\.id, coalesce\( s\.id, p\.id \)/ )
        assert.match( sql[ at( /^\s*INSERT INTO clicks/ ) ], /ORDER BY a\.id, r\.n DESC, 3/ )
        assert.match( sql[ at( /^\s*INSERT INTO articles/ ) ], /WHERE prev NOT IN \( 'other-search', 'other-external', 'other-empty', 'other-internal', 'other-other' \)/ )
        assert.match( sql[ at( /^CREATE OR REPLACE TEMP TABLE/ ) ], /quote = '', escape = '', auto_detect = false, compression = 'gzip'/ )
        assert.ok( !sql.includes( 'ROLLBACK' ) )
    } )

    it( 'escapes quotes in the source path and the recorded file name', async () => {
        const connection = appendConnection()
        await ClickstreamDatabase.appendMonth( Object.assign( { connection }, BASE, {
            source: "/raw/it's/x.tsv.gz",
            note: Object.assign( {}, NOTE, { sourceFile: "it's.tsv.gz" } )
        } ) )
        const sql = sqlOf( { connection } )
        assert.ok( sql.some( ( text ) => text.includes( "'/raw/it''s/x.tsv.gz'" ) ) )
        assert.ok( sql.some( ( text ) => /INSERT INTO months/.test( text ) && text.includes( "'it''s.tsv.gz'" ) ) )
    } )

    it( 'rolls the month back when the database does not match the source', async () => {
        const connection = appendConnection( { written: { rows: '3', clicks: '90', articles: '2' } } )
        await assert.rejects( ClickstreamDatabase.appendMonth( Object.assign( { connection }, BASE ) ), /CS-DB-009: month 2026-11 .*rows 4 -> 3, clicks 100 -> 90/ )
        const sql = sqlOf( { connection } )
        assert.ok( sql.includes( 'ROLLBACK' ) )
        assert.ok( !sql.includes( 'COMMIT' ) )
        assert.ok( !sql.some( ( text ) => /INSERT INTO months/.test( text ) ) )
        assert.ok( sql.includes( 'DROP TABLE IF EXISTS month_rows' ) )
    } )

    it( 'rolls back and passes a DuckDB error through', async () => {
        const connection = appendConnection( { failOn: /^\s*INSERT INTO clicks/ } )
        await assert.rejects( ClickstreamDatabase.appendMonth( Object.assign( { connection }, BASE ) ), /fake failure/ )
        assert.ok( sqlOf( { connection } ).includes( 'ROLLBACK' ) )
    } )

    it( 'refuses a month the database already holds before reading the source', async () => {
        const connection = appendConnection( { found: '1' } )
        await assert.rejects( ClickstreamDatabase.appendMonth( Object.assign( { connection }, BASE ) ), /CS-DB-004: month 2026-11/ )
        assert.ok( !sqlOf( { connection } ).some( ( text ) => /TEMP TABLE/.test( text ) ) )
    } )

    it( 'refuses an empty source, empty fields, unknown types and too large counts without a transaction', async () => {
        const cases = [
            [ { rows: '0', min_clicks: null, max_clicks: null }, /CS-DB-005/ ],
            [ { empty_fields: '2' }, /CS-DB-006: 2 rows/ ],
            [ { unknown_types: '1' }, /CS-DB-007/ ],
            [ { max_clicks: '3000000000' }, /CS-DB-008/ ]
        ]
        await cases.reduce( ( chain, [ change, error ] ) => chain.then( async () => {
            const connection = appendConnection( { source: Object.assign( {}, SOURCE_ROW, change ) } )
            await assert.rejects( ClickstreamDatabase.appendMonth( Object.assign( { connection }, BASE ) ), error )
            const sql = sqlOf( { connection } )
            assert.ok( !sql.includes( 'BEGIN TRANSACTION' ) )
            assert.ok( sql.includes( 'DROP TABLE IF EXISTS month_rows' ) )
        } ), Promise.resolve() )
    } )

    it( 'checks connection, source, month and note', async () => {
        await assert.rejects( ClickstreamDatabase.appendMonth( Object.assign( {}, BASE, { connection: {} } ) ), /CS-DB-001/ )
        const connection = appendConnection()
        await assert.rejects( ClickstreamDatabase.appendMonth( Object.assign( { connection }, BASE, { source: '' } ) ), /CS-DB-002/ )
        await assert.rejects( ClickstreamDatabase.appendMonth( Object.assign( { connection }, BASE, { month: '2026-13x' } ) ), /CS-TITLE-007/ )
        await assert.rejects( ClickstreamDatabase.appendMonth( Object.assign( { connection }, BASE, { note: null } ) ), /CS-DB-011/ )
        await assert.rejects( ClickstreamDatabase.appendMonth( Object.assign( { connection }, BASE, { note: Object.assign( {}, NOTE, { sourceBytes: -1 } ) } ) ), /CS-DB-011/ )
        await assert.rejects( ClickstreamDatabase.appendMonth( Object.assign( { connection }, BASE, { note: Object.assign( {}, NOTE, { toolkitVersion: '' } ) } ) ), /CS-DB-011/ )
    } )
} )


describe( 'ClickstreamDatabase.sortArticles', () => {
    it( 'rewrites the article table sorted by title inside one transaction', async () => {
        const connection = createFakeConnection( { rules: [ [ /count\(\*\) AS count FROM articles/, [ { count: '7' } ] ] ] } )
        const result = await ClickstreamDatabase.sortArticles( { connection } )
        assert.deepEqual( result, { articles: 7 } )
        const sql = sqlOf( { connection } )
        assert.ok( sql.includes( 'INSERT INTO articles_sorted SELECT id, title FROM articles ORDER BY title' ) )
        assert.ok( sql.includes( 'ALTER TABLE articles_sorted RENAME TO articles' ) )
        assert.equal( sql[ sql.length - 1 ], 'COMMIT' )
    } )

    it( 'rolls back when the number of articles changes or a step fails', async () => {
        const changed = createFakeConnection( { rules: [ [ /count\(\*\) AS count FROM articles/, counter( { values: [ 7, 6 ] } ) ] ] } )
        await assert.rejects( ClickstreamDatabase.sortArticles( { connection: changed } ), /CS-DB-010: .*7 -> 6/ )
        assert.ok( sqlOf( { connection: changed } ).includes( 'ROLLBACK' ) )
        const failing = createFakeConnection( { rules: [ [ /count\(\*\) AS count FROM articles/, [ { count: '7' } ] ] ], failOn: /^DROP TABLE articles/ } )
        await assert.rejects( ClickstreamDatabase.sortArticles( { connection: failing } ), /fake failure/ )
        assert.ok( sqlOf( { connection: failing } ).includes( 'ROLLBACK' ) )
        await assert.rejects( ClickstreamDatabase.sortArticles( { connection: undefined } ), /CS-DB-001/ )
    } )
} )


describe( 'ClickstreamDatabase.verify', () => {
    const titles = [ { articles: '5', duplicates: '0' } ]

    it( 'reports a file whose months match their records', async () => {
        const connection = createFakeConnection( {
            rules: [
                [ /duplicates/, titles ],
                [ /FULL JOIN/, [
                    { month: '2026-10', recorded_rows: '4', recorded_clicks: '100', stored_rows: '4', stored_clicks: '100' },
                    { month: '2026-11', recorded_rows: '3', recorded_clicks: '50', stored_rows: '3', stored_clicks: '50' }
                ] ]
            ]
        } )
        const result = await ClickstreamDatabase.verify( { connection } )
        assert.deepEqual( result, {
            articles: 5, duplicateTitles: 0, months: 2, first: '2026-10', last: '2026-11',
            rows: 7, clicks: 150, mismatches: [], ok: true
        } )
    } )

    it( 'names months whose stored rows differ or that have no record, and duplicate titles', async () => {
        const connection = createFakeConnection( {
            rules: [
                [ /duplicates/, [ { articles: '5', duplicates: '1' } ] ],
                [ /FULL JOIN/, [
                    { month: '2026-09', recorded_rows: '4', recorded_clicks: '100', stored_rows: null, stored_clicks: null },
                    { month: '2026-10', recorded_rows: '4', recorded_clicks: '100', stored_rows: '4', stored_clicks: '99' },
                    { month: '2026-11', recorded_rows: null, recorded_clicks: null, stored_rows: '3', stored_clicks: '50' }
                ] ]
            ]
        } )
        const result = await ClickstreamDatabase.verify( { connection } )
        assert.deepEqual( result.mismatches, [ '2026-09', '2026-10', '2026-11' ] )
        assert.equal( result.duplicateTitles, 1 )
        assert.equal( result.ok, false )
        assert.equal( result.rows, 7 )
    } )

    it( 'reports an empty file', async () => {
        const connection = createFakeConnection( { rules: [ [ /duplicates/, [ { articles: '0', duplicates: '0' } ] ] ] } )
        const result = await ClickstreamDatabase.verify( { connection } )
        assert.equal( result.first, null )
        assert.equal( result.last, null )
        assert.equal( result.ok, true )
        await assert.rejects( ClickstreamDatabase.verify( { connection: 'x' } ), /CS-DB-001/ )
    } )
} )
