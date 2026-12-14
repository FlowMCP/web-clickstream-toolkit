import { describe, it, before } from 'node:test'
import { strict as assert } from 'node:assert'
import { lstatSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ClickstreamHealth } from '../../src/clickstream/ClickstreamHealth.mjs'


// Tests run from the repository root (npm test); the workspace is git-ignored.
const home = join( process.cwd(), '.test-home', 'health' )
const NOW = Date.parse( '2026-12-14T00:00:00Z' )
const ARGS = { staleAfterDays: 40, nowMs: NOW }

const write = ( { path, text } ) => {
    mkdirSync( join( path, '..' ), { recursive: true } )
    writeFileSync( path, text )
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
        mkdirSync( home, { recursive: true } )
        write( { path: join( home, 'good', 'de', '2026-09.parquet' ), text: 'x' } )
        write( { path: join( home, 'good', 'de', '2026-11.parquet' ), text: 'xx' } )
        write( { path: join( home, 'good', 'de', 'manifest.json' ), text: JSON.stringify( { lang: 'de', months: {
            '2026-09': { rows: 1, clicks: 20, articles: 1 },
            '2026-11': { rows: 4, clicks: 100, articles: 2 }
        } } ) } )
        write( { path: join( home, 'good', 'en', '2026-11.parquet' ), text: 'x' } )
        write( { path: join( home, 'good', 'en', 'manifest.json' ), text: '{ broken' } )
        write( { path: join( home, 'good', 'probe', 'x.parquet' ), text: 'x' } )
        mkdirSync( join( home, 'good', 'fr' ), { recursive: true } )
        mkdirSync( join( home, 'empty', 'de' ), { recursive: true } )
        write( { path: join( home, 'plain-file' ), text: 'x' } )
        write( { path: join( home, 'years', 'de', '2025-12.parquet' ), text: 'x' } )
        write( { path: join( home, 'years', 'de', '2026-01.parquet' ), text: 'x' } )
        write( { path: join( home, 'years', 'de', '2026-02.parquet' ), text: 'x' } )
        write( { path: join( home, 'years', 'de', 'summary', '2025.parquet' ), text: 'x' } )
        write( { path: join( home, 'years', 'de', 'summary', '2026.parquet' ), text: 'x' } )
        write( { path: join( home, 'years', 'de', 'manifest.json' ), text: JSON.stringify( { lang: 'de', months: {
            '2025-12': { rows: 1, clicks: 20, articles: 1 }, '2026-01': { rows: 1, clicks: 20, articles: 1 }, '2026-02': { rows: 1, clicks: 20, articles: 1 }
        }, summaries: { '2025': { months: [ '2025-12' ] }, '2026': { months: [ '2026-01' ] } } } ) } )
        if( !linkExists( { path: join( home, 'unplugged' ) } ) ) {
            symlinkSync( join( home, 'drive-that-is-gone' ), join( home, 'unplugged' ) )
        }
    } )

    it( 'reports languages, months, gaps and files missing from the manifest', () => {
        const report = ClickstreamHealth.check( Object.assign( { folder: join( home, 'good' ) }, ARGS ) )
        assert.equal( report.status, 'green' )
        assert.equal( report.folder, 'good' )
        assert.equal( report.newestMonth, '2026-11' )
        assert.equal( report.dataAgeDays, 13 )
        assert.deepEqual( report.warnings, [ 'gaps', 'unverified', 'yearFiles' ] )
        assert.deepEqual( report.languages.map( ( language ) => language.lang ), [ 'de', 'en' ] )
        const [ de, en ] = report.languages
        assert.deepEqual( de, {
            lang: 'de', months: 2, first: '2026-09', last: '2026-11', gaps: [ '2026-10' ], unverified: [],
            yearFiles: 0, outdatedYears: [ '2026' ], megabytes: 0, lastMonth: { rows: 4, clicks: 100, articles: 2 }
        } )
        assert.deepEqual( en.unverified, [ '2026-11' ] )
        assert.equal( en.lastMonth, null )
    } )

    it( 'checks year files against the months of their year', () => {
        const report = ClickstreamHealth.check( Object.assign( { folder: join( home, 'years' ) }, ARGS ) )
        const [ de ] = report.languages
        assert.equal( de.yearFiles, 2 )
        assert.deepEqual( de.outdatedYears, [ '2026' ] )
        assert.deepEqual( report.warnings, [ 'stale', 'yearFiles' ] )
    } )

    it( 'warns when the newest month is old', () => {
        const report = ClickstreamHealth.check( { folder: join( home, 'good' ), staleAfterDays: 40, nowMs: Date.parse( '2027-02-01T00:00:00Z' ) } )
        assert.ok( report.warnings.includes( 'stale' ) )
        assert.equal( report.dataAgeDays, 62 )
    } )

    it( 'tells a missing folder, a disconnected drive and a file apart', () => {
        assert.equal( ClickstreamHealth.check( Object.assign( { folder: join( home, 'not-there' ) }, ARGS ) ).situation, 'folderMissing' )
        const unplugged = ClickstreamHealth.check( Object.assign( { folder: join( home, 'unplugged' ) }, ARGS ) )
        assert.equal( unplugged.status, 'red' )
        assert.equal( unplugged.situation, 'driveMissing' )
        assert.equal( unplugged.folder, 'unplugged' )
        assert.equal( ClickstreamHealth.check( Object.assign( { folder: join( home, 'plain-file' ) }, ARGS ) ).situation, 'notAFolder' )
    } )

    it( 'reports a folder without Parquet files as noData', () => {
        const report = ClickstreamHealth.check( Object.assign( { folder: join( home, 'empty' ) }, ARGS ) )
        assert.equal( report.situation, 'noData' )
        assert.deepEqual( report.languages, [] )
    } )

    it( 'checks its arguments', () => {
        assert.throws( () => ClickstreamHealth.check( Object.assign( {}, ARGS, { folder: 'relative' } ) ), /CS-HEALTH-001/ )
        assert.throws( () => ClickstreamHealth.check( { folder: home, staleAfterDays: 0, nowMs: NOW } ), /CS-HEALTH-002/ )
        assert.throws( () => ClickstreamHealth.check( { folder: home, staleAfterDays: 40, nowMs: 'now' } ), /CS-HEALTH-003/ )
    } )
} )
