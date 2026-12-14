import { ArticleTitle } from './ArticleTitle.mjs'


//
// ClickstreamDatabase
// -------------------
// Builds and extends one DuckDB file per language that holds every month of the
// clickstream. Every title is stored once; the clicks are numbers only:
//
//   info     ( key, value )                  language and layout version
//   sources  ( id, name )                    the five referrers that are no article, ids -1 .. -5
//   articles ( id, title )                   every title once, with a number
//   clicks   ( month, curr, prev, type, n )  one row per pair and month
//   months   ( month, rows, clicks, ... )    every month that was added and checked
//
// The clicks are appended month by month and sorted by article inside a month,
// so every month is one block of the file: a question about one month reads one
// block, a question about one article jumps to it inside every block. A new
// month is appended at the end, the file is never rewritten.
//
// appendMonth reads one raw monthly file (tab-separated, gzip: prev, curr, type,
// n) once into a temporary table and counts it. Inside one transaction it adds
// the new titles, appends the clicks, counts them again and records the month.
// When a count differs, nothing of the month is kept.
//
// Every method takes an open DuckDB connection to the database file (dependency
// injection): the caller sets memory, threads and the spill folder.
//

const LAYOUT = '1'
const TYPES = [ 'link', 'external', 'other' ]
const SOURCES = [
    [ -1, 'other-search' ],
    [ -2, 'other-external' ],
    [ -3, 'other-empty' ],
    [ -4, 'other-internal' ],
    [ -5, 'other-other' ]
]
const MAX_INTEGER = 2147483647
const TABLES = [
    'CREATE TABLE IF NOT EXISTS info ( key VARCHAR NOT NULL, value VARCHAR NOT NULL )',
    'CREATE TABLE IF NOT EXISTS sources ( id INTEGER NOT NULL, name VARCHAR NOT NULL )',
    'CREATE TABLE IF NOT EXISTS articles ( id INTEGER NOT NULL, title VARCHAR NOT NULL )',
    'CREATE TABLE IF NOT EXISTS clicks ( month DATE NOT NULL, curr INTEGER NOT NULL, prev INTEGER NOT NULL, type link_type NOT NULL, n INTEGER NOT NULL )',
    `CREATE TABLE IF NOT EXISTS months (
        month DATE NOT NULL, rows BIGINT NOT NULL, clicks BIGINT NOT NULL, articles BIGINT NOT NULL,
        min_clicks BIGINT NOT NULL, new_articles BIGINT NOT NULL, source_file VARCHAR NOT NULL,
        source_bytes BIGINT NOT NULL, toolkit_version VARCHAR NOT NULL, added_at TIMESTAMP NOT NULL
    )`
]


export class ClickstreamDatabase {
    // Creates the tables of an empty file, or checks that an existing file belongs
    // to the same language and layout.
    static async prepare( { connection, lang } ) {
        ClickstreamDatabase.#assertConnection( { connection } )
        ArticleTitle.language( { lang } )

        const { rows: types } = await ClickstreamDatabase.#read( {
            connection,
            sql: "SELECT count(*) AS found FROM duckdb_types() WHERE type_name = 'link_type' AND NOT internal"
        } )
        if( Number( types[ 0 ].found ) === 0 ) {
            await connection.run( `CREATE TYPE link_type AS ENUM ( ${TYPES.map( ( type ) => `'${type}'` ).join( ', ' )} )` )
        }
        await TABLES.reduce( ( chain, sql ) => chain.then( () => connection.run( sql ) ), Promise.resolve() )

        const { rows: info } = await ClickstreamDatabase.#read( { connection, sql: 'SELECT key, value FROM info' } )
        const stored = info
            .reduce( ( map, row ) => {
                map[ row.key ] = row.value

                return map
            }, {} )
        const created = stored[ 'lang' ] === undefined
        if( created ) {
            await connection.run( `INSERT INTO info VALUES ( 'lang', '${lang}' ), ( 'layout', '${LAYOUT}' )` )
            const values = SOURCES.map( ( [ id, name ] ) => `( ${id}, '${name}' )` ).join( ', ' )
            await connection.run( `INSERT INTO sources VALUES ${values}` )
        } else if( stored[ 'lang' ] !== lang ) {
            throw new Error( `CS-DB-003: the database holds language ${stored[ 'lang' ]}, not ${lang}` )
        } else if( stored[ 'layout' ] !== LAYOUT ) {
            throw new Error( `CS-DB-012: the database has layout ${stored[ 'layout' ]}, this toolkit writes layout ${LAYOUT}` )
        }

        return { lang, layout: LAYOUT, created }
    }


    // Appends one month from its raw file (see the header).
    // note { sourceFile, sourceBytes, toolkitVersion } is recorded with the month.
    static async appendMonth( { connection, source, month, note } ) {
        ClickstreamDatabase.#assertConnection( { connection } )
        if( typeof source !== 'string' || source.length === 0 ) {
            throw new Error( 'CS-DB-002: source must be a file path' )
        }
        ArticleTitle.month( { month } )
        const validNote = note !== null && typeof note === 'object'
            && typeof note.sourceFile === 'string' && note.sourceFile.length > 0
            && Number.isInteger( note.sourceBytes ) && note.sourceBytes >= 0
            && typeof note.toolkitVersion === 'string' && note.toolkitVersion.length > 0
        if( !validNote ) {
            throw new Error( 'CS-DB-011: note must be { sourceFile, sourceBytes, toolkitVersion }' )
        }

        const day = `DATE '${month}-01'`
        const { rows: present } = await ClickstreamDatabase.#read( {
            connection,
            sql: `SELECT ( SELECT count(*) FROM months WHERE month = ${day} ) + ( SELECT count(*) FROM ( SELECT 1 FROM clicks WHERE month = ${day} LIMIT 1 ) ) AS found`
        } )
        if( Number( present[ 0 ].found ) > 0 ) {
            throw new Error( `CS-DB-004: month ${month} is already in the database` )
        }

        await connection.run( `CREATE OR REPLACE TEMP TABLE month_rows AS SELECT * FROM ${ClickstreamDatabase.#csvReader( { source } )}` )
        const result = await ClickstreamDatabase.#appendChecked( { connection, month, day, note } )
            .finally( () => connection.run( 'DROP TABLE IF EXISTS month_rows' ) )

        return result
    }


    // Rewrites the article table sorted by title, so a lookup by title reads few
    // row groups. Ids stay the same.
    static async sortArticles( { connection } ) {
        ClickstreamDatabase.#assertConnection( { connection } )
        const { count: before } = await ClickstreamDatabase.#count( { connection, sql: 'SELECT count(*) AS count FROM articles' } )
        await connection.run( 'BEGIN TRANSACTION' )
        const steps = [
            'CREATE TABLE articles_sorted ( id INTEGER NOT NULL, title VARCHAR NOT NULL )',
            'INSERT INTO articles_sorted SELECT id, title FROM articles ORDER BY title',
            'DROP TABLE articles',
            'ALTER TABLE articles_sorted RENAME TO articles'
        ]
        await steps
            .reduce( ( chain, sql ) => chain.then( () => connection.run( sql ) ), Promise.resolve() )
            .then( async () => {
                const { count: after } = await ClickstreamDatabase.#count( { connection, sql: 'SELECT count(*) AS count FROM articles' } )
                if( after !== before ) {
                    throw new Error( `CS-DB-010: sorting changed the number of articles: ${before} -> ${after}` )
                }
                await connection.run( 'COMMIT' )
            } )
            .catch( async ( error ) => {
                await connection.run( 'ROLLBACK' )
                throw error
            } )

        return { articles: before }
    }


    // Counts the whole file again: every title once, and for every recorded month
    // the stored rows and clicks equal the counts recorded when it was added.
    static async verify( { connection } ) {
        ClickstreamDatabase.#assertConnection( { connection } )
        const { rows: titles } = await ClickstreamDatabase.#read( {
            connection,
            sql: 'SELECT count(*) AS articles, count(*) - count( DISTINCT title ) AS duplicates FROM articles'
        } )
        const { rows: months } = await ClickstreamDatabase.#read( {
            connection,
            sql: `SELECT strftime( coalesce( m.month, c.month ), '%Y-%m' ) AS month,
                    m.rows AS recorded_rows, m.clicks AS recorded_clicks,
                    c.rows AS stored_rows, c.clicks AS stored_clicks
                FROM months m
                FULL JOIN ( SELECT month, count(*) AS rows, sum( n ) AS clicks FROM clicks GROUP BY month ) c ON c.month = m.month
                ORDER BY 1`
        } )
        const same = ( { recorded, stored } ) => recorded !== null && stored !== null && Number( recorded ) === Number( stored )
        const mismatches = months
            .filter( ( row ) => !same( { recorded: row.recorded_rows, stored: row.stored_rows } ) || !same( { recorded: row.recorded_clicks, stored: row.stored_clicks } ) )
            .map( ( row ) => row.month )
        const totals = months
            .reduce( ( sum, row ) => ( {
                rows: sum.rows + Number( row.stored_rows === null ? 0 : row.stored_rows ),
                clicks: sum.clicks + Number( row.stored_clicks === null ? 0 : row.stored_clicks )
            } ), { rows: 0, clicks: 0 } )
        const result = {
            articles: Number( titles[ 0 ].articles ),
            duplicateTitles: Number( titles[ 0 ].duplicates ),
            months: months.length,
            first: months.length === 0 ? null : months[ 0 ].month,
            last: months.length === 0 ? null : months[ months.length - 1 ].month,
            rows: totals.rows,
            clicks: totals.clicks,
            mismatches,
            ok: Number( titles[ 0 ].duplicates ) === 0 && mismatches.length === 0
        }

        return result
    }


    static async #appendChecked( { connection, month, day, note } ) {
        const { stats: read } = await ClickstreamDatabase.#sourceStats( { connection } )
        if( read.rows === 0 ) {
            throw new Error( 'CS-DB-005: source holds no rows' )
        }
        if( read.emptyFields > 0 ) {
            throw new Error( `CS-DB-006: ${read.emptyFields} rows with an empty field` )
        }
        if( read.unknownTypes > 0 ) {
            throw new Error( `CS-DB-007: ${read.unknownTypes} rows with a type other than ${TYPES.join( ', ' )}` )
        }
        if( read.maxClicks > MAX_INTEGER ) {
            throw new Error( `CS-DB-008: a pair has ${read.maxClicks} clicks, more than the column holds` )
        }

        const names = SOURCES.map( ( [ , name ] ) => `'${name}'` ).join( ', ' )
        await connection.run( 'BEGIN TRANSACTION' )
        const appended = await ClickstreamDatabase.#count( { connection, sql: 'SELECT count(*) AS count FROM articles' } )
            .then( async ( { count: before } ) => {
                await connection.run( `INSERT INTO articles
                    SELECT ( ( SELECT coalesce( max( id ), 0 ) FROM articles ) + row_number() OVER ( ORDER BY title ) )::INTEGER, title
                    FROM ( SELECT curr AS title FROM month_rows UNION SELECT prev FROM month_rows WHERE prev NOT IN ( ${names} ) ) t
                    WHERE NOT EXISTS ( SELECT 1 FROM articles a WHERE a.title = t.title )` )
                await connection.run( `INSERT INTO clicks
                    SELECT ${day}, a.id, coalesce( s.id, p.id ), r.type::link_type, r.n::INTEGER
                    FROM month_rows r
                    JOIN articles a ON a.title = r.curr
                    LEFT JOIN sources s ON s.name = r.prev
                    LEFT JOIN articles p ON p.title = r.prev
                    ORDER BY a.id, r.n DESC, 3` )
                const { count: after } = await ClickstreamDatabase.#count( { connection, sql: 'SELECT count(*) AS count FROM articles' } )
                const { rows } = await ClickstreamDatabase.#read( {
                    connection,
                    sql: `SELECT count(*) AS rows, coalesce( sum( n ), 0 ) AS clicks, count( DISTINCT curr ) AS articles FROM clicks WHERE month = ${day}`
                } )
                const written = { rows: Number( rows[ 0 ].rows ), clicks: Number( rows[ 0 ].clicks ), articles: Number( rows[ 0 ].articles ) }
                const differences = [ 'rows', 'clicks', 'articles' ]
                    .filter( ( key ) => read[ key ] !== written[ key ] )
                    .map( ( key ) => `${key} ${read[ key ]} -> ${written[ key ]}` )
                if( differences.length > 0 ) {
                    throw new Error( `CS-DB-009: month ${month} in the database does not match the source: ${differences.join( ', ' )}` )
                }
                const newArticles = after - before
                await connection.run( `INSERT INTO months VALUES (
                    ${day}, ${written.rows}, ${written.clicks}, ${written.articles}, ${read.minClicks}, ${newArticles},
                    ${ClickstreamDatabase.#quote( { text: note.sourceFile } )}, ${note.sourceBytes},
                    ${ClickstreamDatabase.#quote( { text: note.toolkitVersion } )}, now()::TIMESTAMP )` )
                await connection.run( 'COMMIT' )

                return { month, rows: written.rows, clicks: written.clicks, articles: written.articles, minClicks: read.minClicks, newArticles }
            } )
            .catch( async ( error ) => {
                await connection.run( 'ROLLBACK' )
                throw error
            } )

        return appended
    }


    static #csvReader( { source } ) {
        const columns = "{ 'prev': 'VARCHAR', 'curr': 'VARCHAR', 'type': 'VARCHAR', 'n': 'BIGINT' }"
        const reader = `read_csv( ${ClickstreamDatabase.#quote( { text: source } )}, delim = '\t', header = false, quote = '', escape = '', auto_detect = false, compression = 'gzip', columns = ${columns} )`

        return reader
    }


    static async #sourceStats( { connection } ) {
        const types = TYPES.map( ( type ) => `'${type}'` ).join( ', ' )
        const { rows } = await ClickstreamDatabase.#read( {
            connection,
            sql: `SELECT
                count(*) AS rows,
                coalesce( sum( n ), 0 ) AS clicks,
                count( DISTINCT curr ) AS articles,
                min( n ) AS min_clicks,
                max( n ) AS max_clicks,
                count(*) FILTER ( WHERE prev IS NULL OR curr IS NULL OR type IS NULL OR n IS NULL OR prev = '' OR curr = '' ) AS empty_fields,
                count(*) FILTER ( WHERE type NOT IN ( ${types} ) ) AS unknown_types
            FROM month_rows`
        } )
        const [ row ] = rows
        const stats = {
            rows: Number( row.rows ),
            clicks: Number( row.clicks ),
            articles: Number( row.articles ),
            minClicks: row.min_clicks === null ? null : Number( row.min_clicks ),
            maxClicks: row.max_clicks === null ? null : Number( row.max_clicks ),
            emptyFields: Number( row.empty_fields ),
            unknownTypes: Number( row.unknown_types )
        }

        return { stats }
    }


    static async #count( { connection, sql } ) {
        const { rows } = await ClickstreamDatabase.#read( { connection, sql } )
        const count = Number( rows[ 0 ].count )

        return { count }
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
            throw new Error( 'CS-DB-001: connection must be an open DuckDB connection' )
        }
    }
}
