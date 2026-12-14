import { describe, it, before } from 'node:test'
import { strict as assert } from 'node:assert'
import { lstatSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ClickstreamHealth } from '../../src/clickstream/ClickstreamHealth.mjs'


// Tests run from the repository root (npm test); the workspace is git-ignored.
const home = join( process.cwd(), '.test-home', 'health-db' )
const NOW = Date.parse( '2026-12-14T00:00:00Z' )
const ARGS = { staleAfterDays: 40, nowMs: NOW }

const GOOD = {
    info: [ { key: 'lang', value: 'de' }, { key: 'layout', value: '1' } ],
    months: [
        { month: '2026-09', rows: '1', clicks: '20', articles: '1' },
        { month: '2026-11', rows: '4', clicks: '100', articles: '2' }
    ]
}

// A stand-in for the DuckDBInstance class: the answer depends on the file
// (<folder>/<name>); it records every open and every close.
const SCENARIOS = {
    'good/clickstream-de.duckdb': GOOD,
    'good/clickstream-en.duckdb': { createError: 'IO Error: Could not set lock on file "/somewhere/clickstream-en.duckdb": Conflicting lock is held' },
    'mixed/clickstream-de.duckdb': GOOD,
    'mixed/clickstream-fr.duckdb': { info: [ { key: 'lang', value: 'fr' }, { key: 'layout', value: '0' } ], months: [] },
    'mixed/clickstream-it.duckdb': { info: [ { key: 'lang', value: 'es' }, { key: 'layout', value: '1' } ], months: GOOD.months },
    'mixed/clickstream-nl.duckdb': { readError: 'Catalog Error: Table with name info does not exist' },
    'busy/clickstream-de.duckdb': { createError: 'IO Error: Could not set lock on file' },
    'nomonths/clickstream-de.duckdb': { info: GOOD.info, months: [] }
}

const createFakeDuck = () => {
    const log = { opened: [], closed: 0, options: [] }
    const DuckDBInstance = {
        log,
        create: async ( file, options ) => {
            const key = file.split( '/' ).slice( -2 ).join( '/' )
            const scenario = SCENARIOS[ key ]
            log.opened.push( key )
            log.options.push( options )
            if( scenario.createError !== undefined ) {
                throw new Error( scenario.createError )
            }
            const connection = {
                run: async () => {},
                runAndReadAll: async ( sql ) => {
                    if( scenario.readError !== undefined ) {
                        throw new Error( scenario.readError )
                    }
                    const rows = /FROM info/.test( sql ) ? scenario.info : scenario.months

                    return { getRowObjectsJson: () => rows }
                },
                closeSync: () => { log.closed = log.closed + 1 }
            }

            return { connect: async () => connection, closeSync: () => { log.closed = log.closed + 1 } }
        }
    }

    return DuckDBInstance
}

const touch = ( { path } ) => {
    mkdirSync( join( path, '..' ), { recursive: true } )
    writeFileSync( path, 'x' )
}

// existsSync follows the link; a link to a missing target still counts here.
const linkExists = ( { path } ) => {
    try {
        lstatSync( path )
        return true
    } catch( error ) {
        return false
    }
}


describe( 'ClickstreamHealth.check', () => {
    before( () => {
        Object.keys( SCENARIOS ).forEach( ( key ) => touch( { path: join( home, key ) } ) )
        touch( { path: join( home, 'good', 'notes.txt' ) } )
        touch( { path: join( home, 'good', 'clickstream-DE.duckdb' ) } )
        mkdirSync( join( home, 'empty' ), { recursive: true } )
        touch( { path: join( home, 'plain-file' ) } )
        if( !linkExists( { path: join( home, 'unplugged' ) } ) ) {
            symlinkSync( join( home, 'target-that-is-gone' ), join( home, 'unplugged' ) )
        }
    } )

    it( 'reports languages, months and gaps, and a busy file without its path', async () => {
        const DuckDBInstance = createFakeDuck()
        const report = await ClickstreamHealth.check( Object.assign( { DuckDBInstance, folder: join( home, 'good' ) }, ARGS ) )
        assert.equal( report.status, 'green' )
        assert.equal( report.folder, 'good' )
        assert.equal( report.newestMonth, '2026-11' )
        assert.equal( report.dataAgeDays, 13 )
        assert.deepEqual( report.warnings, [ 'gaps', 'unreadable' ] )
        assert.deepEqual( report.languages, [ {
            lang: 'de', months: 2, first: '2026-09', last: '2026-11', gaps: [ '2026-10' ], megabytes: 0,
            lastMonth: { rows: 4, clicks: 100, articles: 2 }
        } ] )
        assert.deepEqual( report.unreadable, [ { lang: 'en', reason: 'busy' } ] )
        assert.doesNotMatch( JSON.stringify( report ), /somewhere|\/Users\// )
        assert.deepEqual( DuckDBInstance.log.opened, [ 'good/clickstream-de.duckdb', 'good/clickstream-en.duckdb' ] )
        assert.deepEqual( DuckDBInstance.log.options[ 0 ], { access_mode: 'READ_ONLY' } )
        assert.equal( DuckDBInstance.log.closed, 2 )
    } )

    it( 'names files of another layout, another language or a broken file', async () => {
        const DuckDBInstance = createFakeDuck()
        const report = await ClickstreamHealth.check( Object.assign( { DuckDBInstance, folder: join( home, 'mixed' ) }, ARGS ) )
        assert.equal( report.status, 'green' )
        assert.deepEqual( report.languages.map( ( language ) => language.lang ), [ 'de' ] )
        assert.deepEqual( report.unreadable, [
            { lang: 'fr', reason: 'layout' },
            { lang: 'it', reason: 'mismatch' },
            { lang: 'nl', reason: 'broken' }
        ] )
        assert.equal( DuckDBInstance.log.closed, 8 )
    } )

    it( 'warns when the newest month is old', async () => {
        const report = await ClickstreamHealth.check( { DuckDBInstance: createFakeDuck(), folder: join( home, 'good' ), staleAfterDays: 40, nowMs: Date.parse( '2027-02-01T00:00:00Z' ) } )
        assert.ok( report.warnings.includes( 'stale' ) )
        assert.equal( report.dataAgeDays, 62 )
    } )

    it( 'is red when every file is busy, and when no file or no month is there', async () => {
        const busy = await ClickstreamHealth.check( Object.assign( { DuckDBInstance: createFakeDuck(), folder: join( home, 'busy' ) }, ARGS ) )
        assert.equal( busy.status, 'red' )
        assert.equal( busy.situation, 'unreadable' )
        assert.deepEqual( busy.unreadable, [ { lang: 'de', reason: 'busy' } ] )
        const empty = await ClickstreamHealth.check( Object.assign( { DuckDBInstance: createFakeDuck(), folder: join( home, 'empty' ) }, ARGS ) )
        assert.equal( empty.situation, 'noData' )
        const nomonths = await ClickstreamHealth.check( Object.assign( { DuckDBInstance: createFakeDuck(), folder: join( home, 'nomonths' ) }, ARGS ) )
        assert.equal( nomonths.situation, 'noData' )
        assert.deepEqual( nomonths.languages, [] )
    } )

    it( 'tells a missing folder, a link without target and a file apart', async () => {
        const DuckDBInstance = createFakeDuck()
        const missing = await ClickstreamHealth.check( Object.assign( { DuckDBInstance, folder: join( home, 'not-there' ) }, ARGS ) )
        assert.equal( missing.situation, 'folderMissing' )
        const unplugged = await ClickstreamHealth.check( Object.assign( { DuckDBInstance, folder: join( home, 'unplugged' ) }, ARGS ) )
        assert.equal( unplugged.status, 'red' )
        assert.equal( unplugged.situation, 'targetMissing' )
        assert.equal( unplugged.folder, 'unplugged' )
        const file = await ClickstreamHealth.check( Object.assign( { DuckDBInstance, folder: join( home, 'plain-file' ) }, ARGS ) )
        assert.equal( file.situation, 'notAFolder' )
        assert.deepEqual( DuckDBInstance.log.opened, [] )
    } )

    it( 'checks its arguments', async () => {
        const DuckDBInstance = createFakeDuck()
        await assert.rejects( ClickstreamHealth.check( Object.assign( { DuckDBInstance: null, folder: home }, ARGS ) ), /CS-HEALTH-004/ )
        await assert.rejects( ClickstreamHealth.check( Object.assign( { DuckDBInstance: {}, folder: home }, ARGS ) ), /CS-HEALTH-004/ )
        await assert.rejects( ClickstreamHealth.check( Object.assign( { DuckDBInstance, folder: 'relative' }, ARGS ) ), /CS-HEALTH-001/ )
        await assert.rejects( ClickstreamHealth.check( { DuckDBInstance, folder: home, staleAfterDays: 0, nowMs: NOW } ), /CS-HEALTH-002/ )
        await assert.rejects( ClickstreamHealth.check( { DuckDBInstance, folder: home, staleAfterDays: 40, nowMs: 'now' } ), /CS-HEALTH-003/ )
    } )
} )
