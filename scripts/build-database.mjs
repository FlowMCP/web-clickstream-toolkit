// Build or extend the clickstream database of each language (see src/clickstream/ClickstreamDatabase.mjs).
//
// Usage (every value comes from the environment and is required):
//   CLICKSTREAM_DUCK_MODULE     absolute path to the @duckdb/node-api entry file (lib/index.js)
//   CLICKSTREAM_LANGS           languages, comma-separated, e.g. de or de,en
//   CLICKSTREAM_MONTHS          all, or a comma-separated list of YYYY-MM
//   CLICKSTREAM_RAW_DIR         folder with <lang>/clickstream-<lang>wiki-<YYYY-MM>.tsv.gz
//   CLICKSTREAM_DATA_DIR        target folder; the database is <dir>/clickstream-<lang>.duckdb
//   CLICKSTREAM_TEMP            DuckDB spill folder (an external drive is fine)
//   CLICKSTREAM_MEMORY_LIMIT    DuckDB memory_limit, e.g. 1GB
//   CLICKSTREAM_THREADS         DuckDB threads, e.g. 2
//   CLICKSTREAM_PAUSE_SECONDS   pause between two months, e.g. 5 (gives a weak machine air)
//
//   taskpolicy -c background nice -n 19 node scripts/build-database.mjs
//
// One month at a time, oldest first: the month is read from its raw file, counted,
// appended and counted again inside one transaction, then written to disk
// (CHECKPOINT). A month the database already holds is skipped, so after a stop
// the same command continues. At the end the article table is sorted by title
// (only when titles were added) and the whole file is counted once more.
//
// Exit codes: 0 READY, 1 error (the message starts with a CS-SCRIPT- or CS-DB- code).

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { ArticleTitle } from '../src/clickstream/ArticleTitle.mjs'
import { ClickstreamDatabase } from '../src/clickstream/ClickstreamDatabase.mjs'


const NAMES = [
    'CLICKSTREAM_DUCK_MODULE', 'CLICKSTREAM_LANGS', 'CLICKSTREAM_MONTHS', 'CLICKSTREAM_RAW_DIR',
    'CLICKSTREAM_DATA_DIR', 'CLICKSTREAM_TEMP', 'CLICKSTREAM_MEMORY_LIMIT', 'CLICKSTREAM_THREADS',
    'CLICKSTREAM_PAUSE_SECONDS'
]
const MEMORY = /^[0-9]+(MB|GB)$/


const log = ( { text } ) => {
    console.log( `${new Date().toISOString()} ${text}` )
}


const readSettings = () => {
    const settings = NAMES
        .reduce( ( map, name ) => {
            const value = process.env[ name ]
            if( value === undefined || value.length === 0 ) {
                throw new Error( `CS-SCRIPT-001: environment variable ${name} is required` )
            }
            map[ name ] = value

            return map
        }, {} )
    if( !MEMORY.test( settings[ 'CLICKSTREAM_MEMORY_LIMIT' ] ) ) {
        throw new Error( 'CS-SCRIPT-002: CLICKSTREAM_MEMORY_LIMIT must look like 1GB or 512MB' )
    }
    const numbers = [ 'CLICKSTREAM_THREADS', 'CLICKSTREAM_PAUSE_SECONDS' ]
    const invalid = numbers.filter( ( name ) => !/^[0-9]+$/.test( settings[ name ] ) )
    if( invalid.length > 0 ) {
        throw new Error( `CS-SCRIPT-003: ${invalid.join( ', ' )} must be whole numbers` )
    }
    const langs = settings[ 'CLICKSTREAM_LANGS' ].split( ',' ).map( ( lang ) => ArticleTitle.language( { lang: lang.trim() } ).lang )
    const monthsSetting = settings[ 'CLICKSTREAM_MONTHS' ]
    const months = monthsSetting === 'all'
        ? null
        : monthsSetting.split( ',' ).map( ( month ) => ArticleTitle.month( { month: month.trim() } ).month )

    return { settings, langs, months }
}


const rawMonths = ( { rawDir, lang } ) => {
    const folder = join( rawDir, lang )
    if( !existsSync( folder ) ) {
        throw new Error( `CS-SCRIPT-004: no raw folder for ${lang} (download first)` )
    }
    const pattern = new RegExp( `^clickstream-${lang}wiki-([0-9]{4}-[0-9]{2})\\.tsv\\.gz$` )
    const months = readdirSync( folder )
        .map( ( name ) => pattern.exec( name ) )
        .filter( ( match ) => match !== null )
        .map( ( match ) => ( { month: match[ 1 ], file: join( folder, match[ 0 ] ), name: match[ 0 ] } ) )
        .sort( ( a, b ) => a.month.localeCompare( b.month ) )

    return { months }
}


const pause = ( { seconds } ) => new Promise( ( resolve ) => { setTimeout( resolve, seconds * 1000 ) } )


const buildLanguage = async ( { duck, settings, lang, only, version } ) => {
    const { months: available } = rawMonths( { rawDir: settings[ 'CLICKSTREAM_RAW_DIR' ], lang } )
    const wanted = only === null ? available : available.filter( ( entry ) => only.includes( entry.month ) )
    const missing = only === null ? [] : only.filter( ( month ) => !available.some( ( entry ) => entry.month === month ) )
    if( missing.length > 0 ) {
        throw new Error( `CS-SCRIPT-005: no raw file for ${lang} ${missing.join( ', ' )}` )
    }
    const file = join( settings[ 'CLICKSTREAM_DATA_DIR' ], `clickstream-${lang}.duckdb` )
    const instance = await duck.DuckDBInstance.create( file )
    const connection = await instance.connect()
    const tempDir = settings[ 'CLICKSTREAM_TEMP' ].replaceAll( "'", "''" )
    await connection.run( `SET memory_limit = '${settings[ 'CLICKSTREAM_MEMORY_LIMIT' ]}'` )
    await connection.run( `SET threads = ${Number( settings[ 'CLICKSTREAM_THREADS' ] )}` )
    await connection.run( `SET temp_directory = '${tempDir}'` )

    const { created } = await ClickstreamDatabase.prepare( { connection, lang } )
    log( { text: `${created ? 'CREATED' : 'OPENED'} ${lang} database` } )
    const present = ( await connection.runAndReadAll( "SELECT strftime( month, '%Y-%m' ) AS month FROM months" ) )
        .getRowObjectsJson()
        .map( ( row ) => row.month )
    const pauseSeconds = Number( settings[ 'CLICKSTREAM_PAUSE_SECONDS' ] )

    const counts = await wanted
        .reduce( ( chain, entry ) => chain.then( async ( tally ) => {
            if( present.includes( entry.month ) ) {
                log( { text: `SKIP ${lang} ${entry.month}` } )

                return { added: tally.added, skipped: tally.skipped + 1 }
            }
            const sourceBytes = statSync( entry.file ).size
            log( { text: `START ${lang} ${entry.month} (${Math.round( sourceBytes / 1048576 )} MB)` } )
            const started = Date.now()
            const result = await ClickstreamDatabase.appendMonth( {
                connection,
                source: entry.file,
                month: entry.month,
                note: { sourceFile: entry.name, sourceBytes, toolkitVersion: version }
            } )
            await connection.run( 'CHECKPOINT' )
            const seconds = Math.round( ( Date.now() - started ) / 1000 )
            log( { text: `DONE ${lang} ${entry.month} rows=${result.rows} clicks=${result.clicks} articles=${result.articles} newArticles=${result.newArticles} megabytes=${Math.round( statSync( file ).size / 1000000 )} seconds=${seconds}` } )
            await pause( { seconds: pauseSeconds } )

            return { added: tally.added + 1, skipped: tally.skipped }
        } ), Promise.resolve( { added: 0, skipped: 0 } ) )

    if( counts.added > 0 ) {
        log( { text: `SORT ${lang} articles` } )
        const { articles } = await ClickstreamDatabase.sortArticles( { connection } )
        await connection.run( 'CHECKPOINT' )
        log( { text: `SORTED ${lang} articles=${articles}` } )
    }
    const check = await ClickstreamDatabase.verify( { connection } )
    connection.closeSync()
    instance.closeSync()
    log( { text: `VERIFY ${lang} ok=${check.ok} months=${check.months} (${check.first} .. ${check.last}) rows=${check.rows} clicks=${check.clicks} articles=${check.articles} duplicateTitles=${check.duplicateTitles} mismatches=${check.mismatches.join( ',' )} megabytes=${Math.round( statSync( file ).size / 1000000 )}` } )
    if( !check.ok ) {
        throw new Error( `CS-SCRIPT-007: the ${lang} database failed its final count` )
    }

    return counts
}


const main = async () => {
    const { settings, langs, months } = readSettings()
    const packagePath = new URL( '../package.json', import.meta.url )
    const { version } = JSON.parse( readFileSync( packagePath, 'utf8' ) )
    const duck = await import( settings[ 'CLICKSTREAM_DUCK_MODULE' ] )
        .catch( ( error ) => { throw new Error( `CS-SCRIPT-006: DuckDB module not loadable: ${error.message}` ) } )
    mkdirSync( settings[ 'CLICKSTREAM_TEMP' ], { recursive: true } )
    mkdirSync( settings[ 'CLICKSTREAM_DATA_DIR' ], { recursive: true } )

    const totals = await langs
        .reduce( ( chain, lang ) => chain.then( async ( sum ) => {
            const counts = await buildLanguage( { duck, settings, lang, only: months, version } )

            return { added: sum.added + counts.added, skipped: sum.skipped + counts.skipped }
        } ), Promise.resolve( { added: 0, skipped: 0 } ) )

    log( { text: `READY added=${totals.added} skipped=${totals.skipped} languages=${langs.join( ',' )}` } )
}


main()
    .catch( ( error ) => {
        log( { text: `FAILED ${error.message}` } )
        process.exitCode = 1
    } )
