import { ArticleTitle } from './ArticleTitle.mjs'


//
// ClickstreamConverter
// --------------------
// Turns one monthly clickstream file (tab-separated, gzip: prev, curr, type, n)
// into one Parquet file per language and month, sorted by the requested article
// (curr), so a lookup of one article reads a single row group. The month and the
// language are stored as columns as well, which makes every file self-describing.
//
// The source is read twice: once to count it, once to write it. Afterwards the
// written file is counted again; rows, clicks and articles must match exactly,
// otherwise the conversion fails. Unknown link types, empty fields and lines
// with a wrong number of fields stop the conversion too (no line is skipped).
//
// A year file sums the month files of one year per article and month, split by
// source (search, externalSites, ... wikipediaOther), sorted by article and month.
// A history over many years then reads one file per year instead of one per
// month. The months it covers are written into the Parquet key-value metadata
// (`months`), so a reader can tell which months a year file holds.
//
// Every method takes an open DuckDB connection (dependency injection): the
// caller sets memory, threads and the spill folder.
//

const TYPES = [ 'link', 'external', 'other' ]
const SOURCES = {
    'other-search': 'search',
    'other-external': 'externalSites',
    'other-empty': 'noReferrer',
    'other-internal': 'wikimediaProjects',
    'other-other': 'other'
}
const MIN_ROW_GROUP = 1000
const MAX_ROW_GROUP = 1000000
const YEAR = /^[0-9]{4}$/


export class ClickstreamConverter {
    // Sums the month files of one year into one year file (see the header).
    // expected { rows, clicks }: the sum of articles and clicks of the months as
    // recorded when they were converted; the written file must match both.
    static async summarizeYear( { connection, sources, target, lang, year, months, rowGroupSize, expected } ) {
        ClickstreamConverter.#assertConnection( { connection } )
        ClickstreamConverter.#assertPath( { path: target, name: 'target', code: 'CS-BUILD-003' } )
        ArticleTitle.language( { lang } )
        ClickstreamConverter.#assertRowGroup( { rowGroupSize } )
        if( typeof year !== 'string' || !YEAR.test( year ) ) {
            throw new Error( 'CS-BUILD-009: year must be YYYY' )
        }
        const validLists = Array.isArray( sources ) && Array.isArray( months ) && sources.length > 0 && sources.length === months.length
            && sources.every( ( source ) => typeof source === 'string' && source.length > 0 )
        if( !validLists ) {
            throw new Error( 'CS-BUILD-010: sources and months must be lists of the same, non-zero length' )
        }
        months.forEach( ( month ) => {
            ArticleTitle.month( { month } )
            if( !month.startsWith( `${year}-` ) ) {
                throw new Error( `CS-BUILD-011: month ${month} does not belong to ${year}` )
            }
        } )
        const validExpected = expected !== null && typeof expected === 'object'
            && Number.isInteger( expected.rows ) && Number.isInteger( expected.clicks )
        if( !validExpected ) {
            throw new Error( 'CS-BUILD-012: expected must be { rows, clicks } as integers' )
        }

        const files = sources.map( ( source ) => ClickstreamConverter.#quote( { text: source } ) ).join( ', ' )
        const known = Object.keys( SOURCES ).map( ( prev ) => `'${prev}'` ).join( ', ' )
        const sourceColumns = Object.entries( SOURCES )
            .map( ( [ prev, key ] ) => `coalesce( sum( n ) FILTER ( WHERE prev = '${prev}' ), 0 )::BIGINT AS "${key}"` )
            .join( ', ' )
        const monthList = months.slice().sort().join( ',' )
        await connection.run( `COPY (
            SELECT '${lang}' AS lang, curr, month, sum( n )::BIGINT AS total, ${sourceColumns},
                coalesce( sum( n ) FILTER ( WHERE prev NOT IN ( ${known} ) AND type = 'link' ), 0 )::BIGINT AS "wikipediaLinks",
                coalesce( sum( n ) FILTER ( WHERE prev NOT IN ( ${known} ) AND type <> 'link' ), 0 )::BIGINT AS "wikipediaOther"
            FROM read_parquet( [ ${files} ] )
            GROUP BY curr, month
            ORDER BY curr, month
        ) TO ${ClickstreamConverter.#quote( { text: target } )} ( FORMAT parquet, COMPRESSION zstd, ROW_GROUP_SIZE ${rowGroupSize}, KV_METADATA { months: '${monthList}', lang: '${lang}', year: '${year}' } )` )

        const { rows } = await ClickstreamConverter.#read( {
            connection,
            sql: `SELECT count(*) AS rows, coalesce( sum( total ), 0 ) AS clicks, count( DISTINCT month ) AS months
                FROM read_parquet( ${ClickstreamConverter.#quote( { text: target } )} )`
        } )
        const [ row ] = rows
        const written = { rows: Number( row.rows ), clicks: Number( row.clicks ), months: Number( row.months ) }
        const differences = [
            [ 'rows', expected.rows, written.rows ],
            [ 'clicks', expected.clicks, written.clicks ],
            [ 'months', months.length, written.months ]
        ]
            .filter( ( [ , want, got ] ) => want !== got )
            .map( ( [ key, want, got ] ) => `${key} ${want} -> ${got}` )
        if( differences.length > 0 ) {
            throw new Error( `CS-BUILD-013: year file does not match its months: ${differences.join( ', ' )}` )
        }

        return { lang, year, months: monthList.split( ',' ), rows: written.rows, clicks: written.clicks }
    }


    static async convertMonth( { connection, source, target, lang, month, rowGroupSize } ) {
        ClickstreamConverter.#assertConnection( { connection } )
        ClickstreamConverter.#assertPath( { path: source, name: 'source', code: 'CS-BUILD-002' } )
        ClickstreamConverter.#assertPath( { path: target, name: 'target', code: 'CS-BUILD-003' } )
        ArticleTitle.language( { lang } )
        ArticleTitle.month( { month } )
        ClickstreamConverter.#assertRowGroup( { rowGroupSize } )

        const reader = ClickstreamConverter.#csvReader( { source } )
        const { stats: read } = await ClickstreamConverter.#sourceStats( { connection, reader } )
        if( read.rows === 0 ) {
            throw new Error( 'CS-BUILD-005: source holds no rows' )
        }
        if( read.emptyFields > 0 ) {
            throw new Error( `CS-BUILD-006: ${read.emptyFields} rows with an empty field` )
        }
        if( read.unknownTypes > 0 ) {
            throw new Error( `CS-BUILD-007: ${read.unknownTypes} rows with a type other than ${TYPES.join( ', ' )}` )
        }

        await connection.run( `COPY (
            SELECT '${month}' AS month, '${lang}' AS lang, prev, curr, type, n
            FROM ${reader}
            ORDER BY curr, n DESC, prev
        ) TO ${ClickstreamConverter.#quote( { text: target } )} ( FORMAT parquet, COMPRESSION zstd, ROW_GROUP_SIZE ${rowGroupSize} )` )

        const { stats: written } = await ClickstreamConverter.#parquetStats( { connection, target } )
        const differences = [ 'rows', 'clicks', 'articles' ]
            .filter( ( key ) => read[ key ] !== written[ key ] )
            .map( ( key ) => `${key} ${read[ key ]} -> ${written[ key ]}` )
        if( differences.length > 0 ) {
            throw new Error( `CS-BUILD-008: written file does not match the source: ${differences.join( ', ' )}` )
        }

        const result = {
            lang,
            month,
            rows: written.rows,
            clicks: written.clicks,
            articles: written.articles,
            minClicks: read.minClicks,
            byType: written.byType,
            bySource: written.bySource
        }

        return result
    }


    static #csvReader( { source } ) {
        const columns = "{ 'prev': 'VARCHAR', 'curr': 'VARCHAR', 'type': 'VARCHAR', 'n': 'BIGINT' }"
        const reader = `read_csv( ${ClickstreamConverter.#quote( { text: source } )}, delim = '\t', header = false, quote = '', escape = '', auto_detect = false, compression = 'gzip', columns = ${columns} )`

        return reader
    }


    static async #sourceStats( { connection, reader } ) {
        const types = TYPES.map( ( type ) => `'${type}'` ).join( ', ' )
        const { rows } = await ClickstreamConverter.#read( {
            connection,
            sql: `SELECT
                count(*) AS rows,
                coalesce( sum( n ), 0 ) AS clicks,
                count( DISTINCT curr ) AS articles,
                min( n ) AS min_clicks,
                count(*) FILTER ( WHERE prev IS NULL OR curr IS NULL OR type IS NULL OR n IS NULL OR prev = '' OR curr = '' ) AS empty_fields,
                count(*) FILTER ( WHERE type NOT IN ( ${types} ) ) AS unknown_types
            FROM ${reader}`
        } )
        const [ row ] = rows
        const stats = {
            rows: Number( row.rows ),
            clicks: Number( row.clicks ),
            articles: Number( row.articles ),
            minClicks: row.min_clicks === null ? null : Number( row.min_clicks ),
            emptyFields: Number( row.empty_fields ),
            unknownTypes: Number( row.unknown_types )
        }

        return { stats }
    }


    static async #parquetStats( { connection, target } ) {
        const file = `read_parquet( ${ClickstreamConverter.#quote( { text: target } )} )`
        const typeColumns = TYPES
            .map( ( type ) => `coalesce( sum( n ) FILTER ( WHERE type = '${type}' ), 0 ) AS "type_${type}"` )
        const sourceColumns = Object.entries( SOURCES )
            .map( ( [ prev, key ] ) => `coalesce( sum( n ) FILTER ( WHERE prev = '${prev}' ), 0 ) AS "source_${key}"` )
        const known = Object.keys( SOURCES ).map( ( prev ) => `'${prev}'` ).join( ', ' )
        const { rows } = await ClickstreamConverter.#read( {
            connection,
            sql: `SELECT
                count(*) AS rows,
                coalesce( sum( n ), 0 ) AS clicks,
                count( DISTINCT curr ) AS articles,
                ${typeColumns.join( ',\n                ' )},
                ${sourceColumns.join( ',\n                ' )},
                coalesce( sum( n ) FILTER ( WHERE prev NOT IN ( ${known} ) ), 0 ) AS "source_articles"
            FROM ${file}`
        } )
        const [ row ] = rows
        const byType = TYPES
            .reduce( ( map, type ) => {
                map[ type ] = Number( row[ `type_${type}` ] )

                return map
            }, {} )
        const bySource = Object.values( SOURCES )
            .concat( [ 'articles' ] )
            .reduce( ( map, key ) => {
                map[ key ] = Number( row[ `source_${key}` ] )

                return map
            }, {} )
        const stats = {
            rows: Number( row.rows ),
            clicks: Number( row.clicks ),
            articles: Number( row.articles ),
            byType,
            bySource
        }

        return { stats }
    }


    static async #read( { connection, sql } ) {
        const reader = await connection.runAndReadAll( sql )
        const rows = reader.getRowObjectsJson()

        return { rows }
    }


    static #quote( { text } ) {
        const quoted = `'${String( text ).replaceAll( "'", "''" )}'`

        return quoted
    }


    static #assertConnection( { connection } ) {
        const valid = connection !== null && typeof connection === 'object'
            && typeof connection.run === 'function' && typeof connection.runAndReadAll === 'function'
        if( !valid ) {
            throw new Error( 'CS-BUILD-001: connection must be an open DuckDB connection' )
        }
    }


    static #assertPath( { path, name, code } ) {
        if( typeof path !== 'string' || path.length === 0 ) {
            throw new Error( `${code}: ${name} must be a file path` )
        }
    }


    static #assertRowGroup( { rowGroupSize } ) {
        if( !Number.isInteger( rowGroupSize ) || rowGroupSize < MIN_ROW_GROUP || rowGroupSize > MAX_ROW_GROUP ) {
            throw new Error( `CS-BUILD-004: rowGroupSize must be an integer between ${MIN_ROW_GROUP} and ${MAX_ROW_GROUP}` )
        }
    }
}
