// Convert downloaded clickstream months into Parquet (see src/clickstream/ClickstreamConverter.mjs).
//
// Usage (every value comes from the environment and is required):
//   CLICKSTREAM_DUCK_MODULE     absolute path to the @duckdb/node-api entry file (lib/index.js)
//   CLICKSTREAM_LANGS           languages, comma-separated, e.g. de or de,en
//   CLICKSTREAM_MONTHS          all, or a comma-separated list of YYYY-MM
//   CLICKSTREAM_RAW_DIR         folder with <lang>/clickstream-<lang>wiki-<YYYY-MM>.tsv.gz
//   CLICKSTREAM_PARQUET_DIR     target folder; files land in <lang>/<YYYY-MM>.parquet
//   CLICKSTREAM_TEMP            DuckDB spill folder (same drive as the data)
//   CLICKSTREAM_MEMORY_LIMIT    DuckDB memory_limit, e.g. 1GB
//   CLICKSTREAM_THREADS         DuckDB threads, e.g. 2
//   CLICKSTREAM_ROW_GROUP_SIZE  Parquet row group size, e.g. 122880
//   CLICKSTREAM_PAUSE_SECONDS   pause between two months, e.g. 5 (gives a weak machine air)
//
//   taskpolicy -c background nice -n 19 node scripts/convert-months.mjs
//
// One month at a time: the file is written as <YYYY-MM>.parquet.part, checked
// against the source and only then renamed; the manifest of the language
// (<lang>/manifest.json) records counts, sizes and the conversion time. A month
// whose Parquet file exists and whose manifest entry names the same source size
// and row group size is skipped, so after a stop the same command continues.
//
// Exit codes: 0 READY, 1 error (the message starts with a CS-SCRIPT- or CS-BUILD- code).

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ArticleTitle } from '../src/clickstream/ArticleTitle.mjs'
import { ClickstreamConverter } from '../src/clickstream/ClickstreamConverter.mjs'


const NAMES = [
    'CLICKSTREAM_DUCK_MODULE', 'CLICKSTREAM_LANGS', 'CLICKSTREAM_MONTHS', 'CLICKSTREAM_RAW_DIR',
    'CLICKSTREAM_PARQUET_DIR', 'CLICKSTREAM_TEMP', 'CLICKSTREAM_MEMORY_LIMIT', 'CLICKSTREAM_THREADS',
    'CLICKSTREAM_ROW_GROUP_SIZE', 'CLICKSTREAM_PAUSE_SECONDS'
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
    const numbers = [ 'CLICKSTREAM_THREADS', 'CLICKSTREAM_ROW_GROUP_SIZE', 'CLICKSTREAM_PAUSE_SECONDS' ]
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


const readManifest = ( { path, lang } ) => {
    if( !existsSync( path ) ) {
        return { manifest: { lang, months: {} } }
    }
    const manifest = JSON.parse( readFileSync( path, 'utf8' ) )

    return { manifest }
}


const writeManifest = ( { path, manifest } ) => {
    const sorted = Object.keys( manifest.months )
        .sort()
        .reduce( ( map, month ) => {
            map[ month ] = manifest.months[ month ]

            return map
        }, {} )
    const summaries = manifest.summaries === undefined ? {} : manifest.summaries
    const text = JSON.stringify( { lang: manifest.lang, updatedAt: new Date().toISOString(), months: sorted, summaries }, null, 4 )
    writeFileSync( `${path}.part`, `${text}\n` )
    renameSync( `${path}.part`, path )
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


// Builds <lang>/summary/<YYYY>.parquet for every year whose recorded months differ
// from the converted months of that year (or whose year file is missing).
const summarizeYears = async ( { connection, lang, target, manifestPath, rowGroupSize, pauseSeconds, version } ) => {
    const folder = join( target, 'summary' )
    mkdirSync( folder, { recursive: true } )
    const { manifest: current } = readManifest( { path: manifestPath, lang } )
    const byYear = Object.keys( current.months )
        .sort()
        .filter( ( month ) => existsSync( join( target, `${month}.parquet` ) ) )
        .reduce( ( map, month ) => {
            const year = month.slice( 0, 4 )
            map[ year ] = ( map[ year ] === undefined ? [] : map[ year ] ).concat( [ month ] )

            return map
        }, {} )

    const built = await Object.keys( byYear )
        .sort()
        .reduce( ( chain, year ) => chain.then( async ( count ) => {
            const { manifest } = readManifest( { path: manifestPath, lang } )
            const summaries = manifest.summaries === undefined ? {} : manifest.summaries
            const months = byYear[ year ]
            const file = join( folder, `${year}.parquet` )
            const recorded = summaries[ year ]
            const done = existsSync( file ) && recorded !== undefined
                && recorded.months.join( ',' ) === months.join( ',' ) && recorded.rowGroupSize === rowGroupSize
            if( done ) {
                log( { text: `SKIP ${lang} year ${year}` } )

                return count
            }

            log( { text: `START ${lang} year ${year} (${months.length} months)` } )
            const started = Date.now()
            const expected = months
                .reduce( ( sum, month ) => ( {
                    rows: sum.rows + manifest.months[ month ].articles,
                    clicks: sum.clicks + manifest.months[ month ].clicks
                } ), { rows: 0, clicks: 0 } )
            const part = `${file}.part`
            const sources = months.map( ( month ) => join( target, `${month}.parquet` ) )
            const result = await ClickstreamConverter.summarizeYear( { connection, sources, target: part, lang, year, months, rowGroupSize, expected } )
            renameSync( part, file )
            const seconds = Math.round( ( Date.now() - started ) / 1000 )
            summaries[ year ] = {
                months: result.months,
                rows: result.rows,
                clicks: result.clicks,
                parquetBytes: statSync( file ).size,
                rowGroupSize,
                builtAt: new Date().toISOString(),
                seconds,
                toolkitVersion: version
            }
            manifest.summaries = summaries
            writeManifest( { path: manifestPath, manifest } )
            log( { text: `DONE ${lang} year ${year} months=${months.length} rows=${result.rows} clicks=${result.clicks} seconds=${seconds}` } )
            await pause( { seconds: pauseSeconds } )

            return count + 1
        } ), Promise.resolve( 0 ) )

    return { built }
}


const convertLanguage = async ( { connection, settings, lang, only, version } ) => {
    const { months: available } = rawMonths( { rawDir: settings[ 'CLICKSTREAM_RAW_DIR' ], lang } )
    const wanted = only === null ? available : available.filter( ( entry ) => only.includes( entry.month ) )
    const missing = only === null ? [] : only.filter( ( month ) => !available.some( ( entry ) => entry.month === month ) )
    if( missing.length > 0 ) {
        throw new Error( `CS-SCRIPT-005: no raw file for ${lang} ${missing.join( ', ' )}` )
    }
    const target = join( settings[ 'CLICKSTREAM_PARQUET_DIR' ], lang )
    mkdirSync( target, { recursive: true } )
    const manifestPath = join( target, 'manifest.json' )
    const rowGroupSize = Number( settings[ 'CLICKSTREAM_ROW_GROUP_SIZE' ] )
    const pauseSeconds = Number( settings[ 'CLICKSTREAM_PAUSE_SECONDS' ] )

    const counts = await wanted
        .reduce( ( chain, entry ) => chain.then( async ( tally ) => {
            const { manifest } = readManifest( { path: manifestPath, lang } )
            const parquet = join( target, `${entry.month}.parquet` )
            const sourceBytes = statSync( entry.file ).size
            const recorded = manifest.months[ entry.month ]
            const done = existsSync( parquet ) && recorded !== undefined
                && recorded.sourceBytes === sourceBytes && recorded.rowGroupSize === rowGroupSize
            if( done ) {
                log( { text: `SKIP ${lang} ${entry.month}` } )

                return { converted: tally.converted, skipped: tally.skipped + 1 }
            }

            log( { text: `START ${lang} ${entry.month} (${Math.round( sourceBytes / 1048576 )} MB)` } )
            const started = Date.now()
            const part = `${parquet}.part`
            const result = await ClickstreamConverter.convertMonth( { connection, source: entry.file, target: part, lang, month: entry.month, rowGroupSize } )
            renameSync( part, parquet )
            const seconds = Math.round( ( Date.now() - started ) / 1000 )
            manifest.months[ entry.month ] = {
                rows: result.rows,
                clicks: result.clicks,
                articles: result.articles,
                minClicks: result.minClicks,
                byType: result.byType,
                bySource: result.bySource,
                sourceFile: entry.name,
                sourceBytes,
                parquetBytes: statSync( parquet ).size,
                rowGroupSize,
                convertedAt: new Date().toISOString(),
                seconds,
                toolkitVersion: version
            }
            writeManifest( { path: manifestPath, manifest } )
            log( { text: `DONE ${lang} ${entry.month} rows=${result.rows} clicks=${result.clicks} articles=${result.articles} seconds=${seconds}` } )
            await pause( { seconds: pauseSeconds } )

            return { converted: tally.converted + 1, skipped: tally.skipped }
        } ), Promise.resolve( { converted: 0, skipped: 0 } ) )
    const { built } = await summarizeYears( { connection, lang, target, manifestPath, rowGroupSize, pauseSeconds, version } )

    return { converted: counts.converted, skipped: counts.skipped, built }
}


const main = async () => {
    const { settings, langs, months } = readSettings()
    const packagePath = new URL( '../package.json', import.meta.url )
    const { version } = JSON.parse( readFileSync( packagePath, 'utf8' ) )
    const duck = await import( settings[ 'CLICKSTREAM_DUCK_MODULE' ] )
        .catch( ( error ) => { throw new Error( `CS-SCRIPT-006: DuckDB module not loadable: ${error.message}` ) } )
    mkdirSync( settings[ 'CLICKSTREAM_TEMP' ], { recursive: true } )

    const instance = await duck.DuckDBInstance.create( ':memory:' )
    const connection = await instance.connect()
    const tempDir = settings[ 'CLICKSTREAM_TEMP' ].replaceAll( "'", "''" )
    await connection.run( `SET memory_limit = '${settings[ 'CLICKSTREAM_MEMORY_LIMIT' ]}'` )
    await connection.run( `SET threads = ${Number( settings[ 'CLICKSTREAM_THREADS' ] )}` )
    await connection.run( `SET temp_directory = '${tempDir}'` )
    await connection.run( 'SET preserve_insertion_order = false' )

    const totals = await langs
        .reduce( ( chain, lang ) => chain.then( async ( sum ) => {
            const counts = await convertLanguage( { connection, settings, lang, only: months, version } )

            return { converted: sum.converted + counts.converted, skipped: sum.skipped + counts.skipped, years: sum.years + counts.built }
        } ), Promise.resolve( { converted: 0, skipped: 0, years: 0 } ) )

    connection.closeSync()
    instance.closeSync()
    log( { text: `READY converted=${totals.converted} skipped=${totals.skipped} years=${totals.years} languages=${langs.join( ',' )}` } )
}


main()
    .catch( ( error ) => {
        log( { text: `FAILED ${error.message}` } )
        process.exitCode = 1
    } )
