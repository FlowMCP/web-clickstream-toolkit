import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'


//
// ClickstreamHealth
// -----------------
// Preflight for the Parquet folder: is the folder reachable, which languages and
// months are there, are months missing in between, are all files recorded in the
// manifest of their language, and how old is the newest month? It never throws
// for the state of the folder; an unreachable folder is a successful red report
// with a `situation` the caller turns into its own message. Reports carry the
// folder name only, never the full path.
//
// The folder is usually a link in the FlowMCP resources folder that points to an
// external drive. A link whose target is gone means the drive is not connected.
//
// situation: null | 'folderMissing' | 'driveMissing' | 'notAFolder' | 'noData'
// warnings:  'stale' | 'gaps' | 'unverified' | 'yearFiles' (any combination)
//

const DAY_MS = 86400000
const LANGUAGE = /^[a-z]{2,3}$/
const MONTH_FILE = /^([0-9]{4}-[0-9]{2})\.parquet$/
const MANIFEST = 'manifest.json'
const SUMMARY = 'summary'
const YEAR_FILE = /^([0-9]{4})\.parquet$/


export class ClickstreamHealth {
    static check( { folder, staleAfterDays, nowMs } ) {
        if( typeof folder !== 'string' || !folder.startsWith( '/' ) ) {
            throw new Error( 'CS-HEALTH-001: folder must be the absolute path of the Parquet folder' )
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
            return ClickstreamHealth.#red( { name, situation: state } )
        }

        const languages = readdirSync( folder )
            .filter( ( entry ) => LANGUAGE.test( entry ) )
            .sort()
            .map( ( lang ) => ClickstreamHealth.#language( { folder, lang } ) )
            .filter( ( language ) => language.months > 0 )
        if( languages.length === 0 ) {
            return ClickstreamHealth.#red( { name, situation: 'noData' } )
        }

        const newestMonth = languages
            .map( ( language ) => language.last )
            .sort()
            .pop()
        const { dataAgeDays } = ClickstreamHealth.#age( { month: newestMonth, nowMs } )
        const warnings = [
            [ 'stale', dataAgeDays > staleAfterDays ],
            [ 'gaps', languages.some( ( language ) => language.gaps.length > 0 ) ],
            [ 'unverified', languages.some( ( language ) => language.unverified.length > 0 ) ],
            [ 'yearFiles', languages.some( ( language ) => language.outdatedYears.length > 0 ) ]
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
            languages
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
            return { state: 'driveMissing' }
        }
        if( !target.isDirectory() ) {
            return { state: 'notAFolder' }
        }

        return { state: 'folder' }
    }


    static #language( { folder, lang } ) {
        const path = join( folder, lang )
        const entries = ClickstreamHealth.#try( { read: () => readdirSync( path ) } )
        const files = entries === null ? [] : entries
        const months = files
            .map( ( entry ) => MONTH_FILE.exec( entry ) )
            .filter( ( match ) => match !== null )
            .map( ( match ) => match[ 1 ] )
            .sort()
        const { manifest } = ClickstreamHealth.#manifest( { path } )
        const recorded = manifest === null ? {} : manifest.months
        const unverified = months.filter( ( month ) => recorded[ month ] === undefined )
        const bytes = months
            .map( ( month ) => statSync( join( path, `${month}.parquet` ) ).size )
            .reduce( ( sum, size ) => sum + size, 0 )
        const first = months.length === 0 ? null : months[ 0 ]
        const last = months.length === 0 ? null : months[ months.length - 1 ]
        const gaps = first === null ? [] : ClickstreamHealth.#gaps( { months, first, last } )
        const lastEntry = last === null ? undefined : recorded[ last ]
        const { yearFiles, outdatedYears } = ClickstreamHealth.#yearFiles( { path, months, manifest } )

        const language = {
            lang,
            months: months.length,
            first,
            last,
            gaps,
            unverified,
            megabytes: Math.round( bytes / 1048576 ),
            yearFiles,
            outdatedYears,
            lastMonth: lastEntry === undefined ? null : { rows: lastEntry.rows, clicks: lastEntry.clicks, articles: lastEntry.articles }
        }

        return language
    }


    // A year is outdated when its year file is missing or the manifest does not
    // record it with exactly the months of that year that are present now.
    static #yearFiles( { path, months, manifest } ) {
        const entries = ClickstreamHealth.#try( { read: () => readdirSync( join( path, SUMMARY ) ) } )
        const present = new Set( ( entries === null ? [] : entries )
            .map( ( entry ) => YEAR_FILE.exec( entry ) )
            .filter( ( match ) => match !== null )
            .map( ( match ) => match[ 1 ] ) )
        const recorded = manifest === null || manifest.summaries === undefined || manifest.summaries === null ? {} : manifest.summaries
        const byYear = months
            .reduce( ( map, month ) => {
                const year = month.slice( 0, 4 )
                map[ year ] = ( map[ year ] === undefined ? [] : map[ year ] ).concat( [ month ] )

                return map
            }, {} )
        const outdatedYears = Object.keys( byYear )
            .sort()
            .filter( ( year ) => {
                const entry = recorded[ year ]
                const matches = entry !== undefined && Array.isArray( entry.months ) && entry.months.join( ',' ) === byYear[ year ].join( ',' )

                return !present.has( year ) || !matches
            } )

        return { yearFiles: present.size, outdatedYears }
    }


    static #manifest( { path } ) {
        const text = ClickstreamHealth.#try( { read: () => readFileSync( join( path, MANIFEST ), 'utf8' ) } )
        if( text === null ) {
            return { manifest: null }
        }
        const parsed = ClickstreamHealth.#try( { read: () => JSON.parse( text ) } )
        const valid = parsed !== null && typeof parsed === 'object' && parsed.months !== null && typeof parsed.months === 'object'

        return { manifest: valid ? parsed : null }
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


    static #red( { name, situation } ) {
        const report = {
            status: 'red',
            situation,
            warnings: [],
            folder: name,
            newestMonth: null,
            dataAgeDays: null,
            staleAfterDays: null,
            languages: []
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
