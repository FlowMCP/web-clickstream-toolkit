import { lstatSync, readdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'


//
// ClickstreamHealth
// -----------------
// Preflight for the clickstream data folder: is the folder reachable, which
// language databases (clickstream-<lang>.duckdb) are there, which months does
// each hold, are months missing in between, and how old is the newest month?
// Every file is opened read-only for a moment, with file access switched off.
// It never throws for the state of the folder; an unreachable folder is a
// successful red report with a `situation` the caller turns into its own
// message. Reports carry the folder name only, never a path, and never a raw
// DuckDB message (those name the full path).
//
// The folder is usually a link in the FlowMCP resources folder. A link whose
// target is gone means the data folder (or the drive it lies on) is not there.
//
// situation: null | 'folderMissing' | 'targetMissing' | 'notAFolder' | 'noData' | 'unreadable'
// warnings:  'stale' | 'gaps' | 'unreadable' (any combination)
// unreadable reasons: 'busy' (another process writes the file, e.g. the monthly
//                     update) | 'layout' (built by another toolkit version) |
//                     'mismatch' (the file holds another language) | 'broken'
//

const DAY_MS = 86400000
const DATABASE = /^clickstream-([a-z]{2,3})\.duckdb$/
const LAYOUT = '1'


export class ClickstreamHealth {
    static async check( { DuckDBInstance, folder, staleAfterDays, nowMs } ) {
        const validDuck = DuckDBInstance !== null && DuckDBInstance !== undefined && typeof DuckDBInstance.create === 'function'
        if( !validDuck ) {
            throw new Error( 'CS-HEALTH-004: DuckDBInstance must be the DuckDBInstance class of @duckdb/node-api' )
        }
        if( typeof folder !== 'string' || !folder.startsWith( '/' ) ) {
            throw new Error( 'CS-HEALTH-001: folder must be the absolute path of the clickstream data folder' )
        }
        if( !Number.isInteger( staleAfterDays ) || staleAfterDays < 1 ) {
            throw new Error( 'CS-HEALTH-002: staleAfterDays must be an integer >= 1' )
        }
        if( typeof nowMs !== 'number' || !Number.isFinite( nowMs ) ) {
            throw new Error( 'CS-HEALTH-003: nowMs must be a timestamp in milliseconds' )
        }

        const name = basename( folder )
        const { state } = ClickstreamHealth.#folderState( { folder } )
        if( state !== 'folder' ) {
            return ClickstreamHealth.#red( { name, situation: state, unreadable: [] } )
        }

        const files = readdirSync( folder )
            .map( ( entry ) => DATABASE.exec( entry ) )
            .filter( ( match ) => match !== null )
            .map( ( match ) => ( { lang: match[ 1 ], file: join( folder, match[ 0 ] ) } ) )
            .sort( ( a, b ) => a.lang.localeCompare( b.lang ) )
        const inspected = await files
            .reduce( ( chain, entry ) => chain.then( async ( list ) => {
                const result = await ClickstreamHealth.#language( { DuckDBInstance, lang: entry.lang, file: entry.file } )

                return list.concat( [ result ] )
            } ), Promise.resolve( [] ) )
        const unreadable = inspected
            .filter( ( entry ) => entry.reason !== undefined )
            .map( ( entry ) => ( { lang: entry.lang, reason: entry.reason } ) )
        const languages = inspected
            .filter( ( entry ) => entry.reason === undefined && entry.months > 0 )
        if( languages.length === 0 ) {
            return ClickstreamHealth.#red( { name, situation: unreadable.length > 0 ? 'unreadable' : 'noData', unreadable } )
        }

        const newestMonth = languages
            .map( ( language ) => language.last )
            .sort()
            .pop()
        const { dataAgeDays } = ClickstreamHealth.#age( { month: newestMonth, nowMs } )
        const warnings = [
            [ 'stale', dataAgeDays > staleAfterDays ],
            [ 'gaps', languages.some( ( language ) => language.gaps.length > 0 ) ],
            [ 'unreadable', unreadable.length > 0 ]
        ]
            .filter( ( [ , active ] ) => active )
            .map( ( [ warning ] ) => warning )

        const report = {
            status: 'green',
            situation: null,
            warnings,
            folder: name,
            newestMonth,
            dataAgeDays,
            staleAfterDays,
            languages,
            unreadable
        }

        return report
    }


    static #folderState( { folder } ) {
        const link = ClickstreamHealth.#try( { read: () => lstatSync( folder ) } )
        if( link === null ) {
            return { state: 'folderMissing' }
        }
        const target = ClickstreamHealth.#try( { read: () => statSync( folder ) } )
        if( target === null ) {
            return { state: 'targetMissing' }
        }
        if( !target.isDirectory() ) {
            return { state: 'notAFolder' }
        }

        return { state: 'folder' }
    }


    // Opens one database read-only and reads its language, layout and months.
    static async #language( { DuckDBInstance, lang, file } ) {
        const megabytes = Math.round( statSync( file ).size / 1000000 )
        const read = await ClickstreamHealth.#readDatabase( { DuckDBInstance, file } )
            .then( ( data ) => ( { data } ) )
            .catch( ( error ) => ( { reason: /lock/i.test( String( error.message ) ) ? 'busy' : 'broken' } ) )
        if( read.reason !== undefined ) {
            return { lang, reason: read.reason }
        }
        const { info, months } = read.data
        if( info[ 'layout' ] !== LAYOUT ) {
            return { lang, reason: 'layout' }
        }
        if( info[ 'lang' ] !== lang ) {
            return { lang, reason: 'mismatch' }
        }

        const list = months.map( ( row ) => row.month )
        const first = list.length === 0 ? null : list[ 0 ]
        const last = list.length === 0 ? null : list[ list.length - 1 ]
        const gaps = first === null ? [] : ClickstreamHealth.#gaps( { months: list, first, last } )
        const lastRow = list.length === 0 ? null : months[ months.length - 1 ]
        const language = {
            lang,
            months: list.length,
            first,
            last,
            gaps,
            megabytes,
            lastMonth: lastRow === null ? null : { rows: Number( lastRow.rows ), clicks: Number( lastRow.clicks ), articles: Number( lastRow.articles ) }
        }

        return language
    }


    static async #readDatabase( { DuckDBInstance, file } ) {
        const instance = await DuckDBInstance.create( file, { access_mode: 'READ_ONLY' } )
        const connection = await instance.connect()
        const data = await ClickstreamHealth.#readTables( { connection } )
            .finally( () => {
                connection.closeSync()
                instance.closeSync()
            } )

        return data
    }


    static async #readTables( { connection } ) {
        await connection.run( "SET threads = 1; SET memory_limit = '256MB'; SET enable_external_access = false" )
        const infoRows = ( await connection.runAndReadAll( 'SELECT key, value FROM info' ) ).getRowObjectsJson()
        const info = infoRows
            .reduce( ( map, row ) => {
                map[ row.key ] = row.value

                return map
            }, {} )
        const months = info[ 'layout' ] !== LAYOUT
            ? []
            : ( await connection.runAndReadAll( "SELECT strftime( month, '%Y-%m' ) AS month, rows, clicks, articles FROM months ORDER BY month" ) ).getRowObjectsJson()

        return { info, months }
    }


    static #gaps( { months, first, last } ) {
        const present = new Set( months )
        const [ firstYear, firstMonth ] = first.split( '-' ).map( Number )
        const [ lastYear, lastMonth ] = last.split( '-' ).map( Number )
        const span = ( lastYear - firstYear ) * 12 + ( lastMonth - firstMonth ) + 1
        const gaps = Array.from( { length: span }, ( _, index ) => {
            const total = firstYear * 12 + ( firstMonth - 1 ) + index
            const month = `${Math.floor( total / 12 )}-${String( total % 12 + 1 ).padStart( 2, '0' )}`

            return month
        } )
            .filter( ( month ) => !present.has( month ) )

        return gaps
    }


    // A month's data are complete at the first day of the next month.
    static #age( { month, nowMs } ) {
        const [ year, monthNumber ] = month.split( '-' ).map( Number )
        const endMs = Date.UTC( year, monthNumber, 1 )
        const dataAgeDays = Math.floor( ( nowMs - endMs ) / DAY_MS )

        return { dataAgeDays }
    }


    static #red( { name, situation, unreadable } ) {
        const report = {
            status: 'red',
            situation,
            warnings: [],
            folder: name,
            newestMonth: null,
            dataAgeDays: null,
            staleAfterDays: null,
            languages: [],
            unreadable
        }

        return report
    }


    static #try( { read } ) {
        try {
            return read()
        } catch( error ) {
            return null
        }
    }
}
