import { ArticleTitle } from './ArticleTitle.mjs'


//
// ClickstreamQuery
// ----------------
// Read-only questions against the monthly Parquet files that ClickstreamConverter
// writes: <folder>/<lang>/<YYYY-MM>.parquet, each sorted by the requested
// article (curr). A history also uses the year files
// <folder>/<lang>/summary/<YYYY>.parquet for the months they cover.
// Every method takes an open DuckDB connection (dependency injection), so the
// caller decides memory, threads and which folder DuckDB may read.
//
// Where readers come from (prev) is reported in fixed categories:
//   search            other-search       an external search engine
//   externalSites     other-external     any other external website
//   noReferrer        other-empty        no referrer (typed, bookmarks, apps, unknown bots)
//   wikimediaProjects other-internal     another Wikimedia project
//   other             other-other        anything else
//   wikipediaLinks    <article>, link    a link in another article of the same Wikipedia
//   wikipediaOther    <article>, other   from another article without a link (search box, edits)
//
// Pairs with fewer than 10 clicks are removed by Wikimedia before publication
// (measured: the smallest value is 10 in every month), so every total is a lower
// bound; a missing article means it had no pair with 10 or more clicks.
//

const MAX_LIMIT = 500
const SOURCES = {
    'other-search': 'search',
    'other-external': 'externalSites',
    'other-empty': 'noReferrer',
    'other-internal': 'wikimediaProjects',
    'other-other': 'other'
}
const CATEGORIES = [ 'search', 'externalSites', 'noReferrer', 'wikimediaProjects', 'other', 'wikipediaLinks', 'wikipediaOther' ]
const MONTH_FILE = /([0-9]{4}-[0-9]{2})\.parquet$/
const YEAR_FILE = /\/summary\/[0-9]{4}\.parquet$/
const SUGGESTIONS = 5


export class ClickstreamQuery {
    static async months( { connection, folder, lang } ) {
        ClickstreamQuery.#assertConnection( { connection } )
        ClickstreamQuery.#assertFolder( { folder } )
        ArticleTitle.language( { lang } )
        const pattern = `${folder}/${lang}/*.parquet`
        const { rows } = await ClickstreamQuery.#read( {
            connection,
            sql: `SELECT file FROM glob( ${ClickstreamQuery.#quote( { text: pattern } )} )`
        } )
        const months = rows
            .map( ( row ) => MONTH_FILE.exec( row.file ) )
            .filter( ( match ) => match !== null )
            .map( ( match ) => match[ 1 ] )
            .sort()

        return { lang, months }
    }


    // Where the readers of one article came from in one month.
    static async articleSources( { connection, folder, lang, month, title, limit } ) {
        ClickstreamQuery.#assertLimit( { limit } )
        const prepared = await ClickstreamQuery.#prepare( { connection, folder, lang, month, title } )
        if( prepared.found === false ) { return prepared }
        const { file, resolvedMonth, article } = prepared

        const { rows } = await ClickstreamQuery.#read( {
            connection,
            sql: `SELECT prev, type, n FROM read_parquet( ${ClickstreamQuery.#quote( { text: file } )} ) WHERE curr = $1 ORDER BY n DESC, prev`,
            values: [ article ]
        } )
        if( rows.length === 0 ) {
            const { suggestions } = await ClickstreamQuery.#suggest( { connection, file, article } )

            return { found: false, missing: 'article', lang, month: resolvedMonth, title: article, suggestions }
        }

        const total = rows.reduce( ( sum, row ) => sum + Number( row.n ), 0 )
        const counts = rows
            .reduce( ( map, row ) => {
                const { category } = ClickstreamQuery.#category( { prev: row.prev, type: row.type } )
                map[ category ] = map[ category ] + Number( row.n )

                return map
            }, ClickstreamQuery.#zeroCounts() )
        const sources = CATEGORIES
            .reduce( ( map, key ) => {
                map[ key ] = { clicks: counts[ key ], percent: ClickstreamQuery.#percent( { part: counts[ key ], whole: total } ) }

                return map
            }, {} )
        const articleRows = rows.filter( ( row ) => SOURCES[ row.prev ] === undefined )
        const top = articleRows
            .slice( 0, limit )
            .map( ( row ) => ( {
                article: row.prev,
                type: row.type,
                clicks: Number( row.n ),
                percent: ClickstreamQuery.#percent( { part: Number( row.n ), whole: total } )
            } ) )

        const result = {
            found: true,
            lang,
            month: resolvedMonth,
            title: article,
            total,
            sources,
            referringArticles: { count: articleRows.length, shown: top.length, top }
        }

        return result
    }


    // Readers of one article per month, split by source, over a range of months.
    static async articleHistory( { connection, folder, lang, title, from, to } ) {
        ClickstreamQuery.#assertConnection( { connection } )
        ClickstreamQuery.#assertFolder( { folder } )
        const { article } = ClickstreamQuery.#article( { title, lang } )
        const { months } = await ClickstreamQuery.months( { connection, folder, lang } )
        if( months.length === 0 ) {
            return { found: false, missing: 'language', lang, title: article }
        }
        const first = from === 'first' ? months[ 0 ] : ArticleTitle.month( { month: from } ).month
        const last = to === 'latest' ? months[ months.length - 1 ] : ArticleTitle.month( { month: to } ).month
        if( first > last ) {
            throw new Error( `CS-QUERY-004: from ${first} lies after to ${last}` )
        }
        const inRange = months.filter( ( month ) => month >= first && month <= last )
        if( inRange.length === 0 ) {
            return { found: false, missing: 'month', lang, title: article, month: `${first}..${last}`, available: ClickstreamQuery.#available( { months } ) }
        }

        // A month covered by a year file is read from there, every other month from its month file.
        const { byMonth: yearFileOf } = await ClickstreamQuery.#yearFiles( { connection, folder, lang } )
        const fromYears = inRange.filter( ( month ) => yearFileOf[ month ] !== undefined )
        const fromMonths = inRange.filter( ( month ) => yearFileOf[ month ] === undefined )
        const yearFiles = fromYears
            .map( ( month ) => yearFileOf[ month ] )
            .filter( ( file, index, list ) => list.indexOf( file ) === index )
        const categoryColumns = CATEGORIES.map( ( key ) => `"${key}"` ).join( ', ' )
        const yearPart = fromYears.length === 0
            ? []
            : [ `SELECT month, total, ${categoryColumns}
                FROM read_parquet( [ ${yearFiles.map( ( file ) => ClickstreamQuery.#quote( { text: file } ) ).join( ', ' )} ] )
                WHERE curr = $1 AND month IN ( ${fromYears.map( ( month ) => `'${month}'` ).join( ', ' )} )` ]
        const known = Object.keys( SOURCES ).map( ( prev ) => `'${prev}'` ).join( ', ' )
        const sourceColumns = Object.entries( SOURCES )
            .map( ( [ prev, key ] ) => `coalesce( sum( n ) FILTER ( WHERE prev = '${prev}' ), 0 )::BIGINT AS "${key}"` )
            .join( ', ' )
        const monthFiles = fromMonths
            .map( ( month ) => ClickstreamQuery.#quote( { text: ClickstreamQuery.#file( { folder, lang, month } ) } ) )
            .join( ', ' )
        const monthPart = fromMonths.length === 0
            ? []
            : [ `SELECT month, sum( n )::BIGINT AS total, ${sourceColumns},
                coalesce( sum( n ) FILTER ( WHERE prev NOT IN ( ${known} ) AND type = 'link' ), 0 )::BIGINT AS "wikipediaLinks",
                coalesce( sum( n ) FILTER ( WHERE prev NOT IN ( ${known} ) AND type <> 'link' ), 0 )::BIGINT AS "wikipediaOther"
                FROM read_parquet( [ ${monthFiles} ] ) WHERE curr = $1 GROUP BY month` ]
        const union = yearPart.concat( monthPart ).join( '\n                UNION ALL\n                ' )
        const { rows } = await ClickstreamQuery.#read( {
            connection,
            sql: `SELECT * FROM ( ${union} ) ORDER BY month`,
            values: [ article ]
        } )
        if( rows.length === 0 ) {
            const latest = ClickstreamQuery.#file( { folder, lang, month: inRange[ inRange.length - 1 ] } )
            const { suggestions } = await ClickstreamQuery.#suggest( { connection, file: latest, article } )

            return { found: false, missing: 'article', lang, title: article, month: `${first}..${last}`, suggestions }
        }

        const byMonth = rows
            .reduce( ( map, row ) => {
                map[ row.month ] = row

                return map
            }, {} )
        const columns = [ 'month', 'total' ].concat( CATEGORIES ).concat( [ 'searchPercent' ] )
        const table = inRange
            .map( ( month ) => {
                const row = byMonth[ month ]
                const total = row === undefined ? 0 : Number( row.total )
                const values = CATEGORIES.map( ( key ) => row === undefined ? 0 : Number( row[ key ] ) )
                const search = values[ 0 ]

                return [ month, total ].concat( values ).concat( [ ClickstreamQuery.#percent( { part: search, whole: total } ) ] )
            } )
        const totalClicks = table.reduce( ( sum, row ) => sum + row[ 1 ], 0 )
        const searchClicks = table.reduce( ( sum, row ) => sum + row[ 2 ], 0 )
        const peak = table.reduce( ( best, row ) => row[ 1 ] > best[ 1 ] ? row : best, table[ 0 ] )
        const listed = table.filter( ( row ) => row[ 1 ] > 0 )

        const result = {
            found: true,
            lang,
            title: article,
            from: first,
            to: last,
            summary: {
                monthsLoaded: inRange.length,
                monthsListed: listed.length,
                firstListed: listed[ 0 ][ 0 ],
                lastListed: listed[ listed.length - 1 ][ 0 ],
                totalClicks,
                searchClicks,
                searchPercent: ClickstreamQuery.#percent( { part: searchClicks, whole: totalClicks } ),
                peakMonth: peak[ 0 ],
                peakClicks: peak[ 1 ]
            },
            readFrom: { yearFiles: yearFiles.length, monthFiles: fromMonths.length },
            columns,
            rows: table
        }

        return result
    }


    // Where the readers of one article went next in one month.
    static async nextArticles( { connection, folder, lang, month, title, limit } ) {
        ClickstreamQuery.#assertLimit( { limit } )
        const prepared = await ClickstreamQuery.#prepare( { connection, folder, lang, month, title } )
        if( prepared.found === false ) { return prepared }
        const { file, resolvedMonth, article } = prepared
        const source = `read_parquet( ${ClickstreamQuery.#quote( { text: file } )} )`

        const { rows: viewRows } = await ClickstreamQuery.#read( {
            connection,
            sql: `SELECT coalesce( sum( n ), 0 ) AS views FROM ${source} WHERE curr = $1`,
            values: [ article ]
        } )
        const { rows } = await ClickstreamQuery.#read( {
            connection,
            sql: `SELECT curr, type, n, count(*) OVER () AS targets, sum( n ) OVER () AS clicks_out
                FROM ${source} WHERE prev = $1 ORDER BY n DESC, curr LIMIT ${limit}`,
            values: [ article ]
        } )
        const views = Number( viewRows[ 0 ].views )
        if( views === 0 && rows.length === 0 ) {
            const { suggestions } = await ClickstreamQuery.#suggest( { connection, file, article } )

            return { found: false, missing: 'article', lang, month: resolvedMonth, title: article, suggestions }
        }

        const clicksOut = rows.length === 0 ? 0 : Number( rows[ 0 ].clicks_out )
        const next = rows
            .map( ( row ) => ( {
                article: row.curr,
                type: row.type,
                clicks: Number( row.n ),
                percent: ClickstreamQuery.#percent( { part: Number( row.n ), whole: clicksOut } )
            } ) )

        const result = {
            found: true,
            lang,
            month: resolvedMonth,
            title: article,
            views,
            clicksOut,
            clickThroughPercent: ClickstreamQuery.#percent( { part: clicksOut, whole: views } ),
            targetCount: rows.length === 0 ? 0 : Number( rows[ 0 ].targets ),
            shown: next.length,
            next
        }

        return result
    }


    static async #prepare( { connection, folder, lang, month, title } ) {
        ClickstreamQuery.#assertConnection( { connection } )
        ClickstreamQuery.#assertFolder( { folder } )
        const { article } = ClickstreamQuery.#article( { title, lang } )
        const { months } = await ClickstreamQuery.months( { connection, folder, lang } )
        if( months.length === 0 ) {
            return { found: false, missing: 'language', lang, title: article }
        }
        const resolvedMonth = month === 'latest' ? months[ months.length - 1 ] : ArticleTitle.month( { month } ).month
        if( !months.includes( resolvedMonth ) ) {
            return { found: false, missing: 'month', lang, month: resolvedMonth, title: article, available: ClickstreamQuery.#available( { months } ) }
        }
        const file = ClickstreamQuery.#file( { folder, lang, month: resolvedMonth } )

        return { found: true, file, resolvedMonth, article }
    }


    // Year files (<lang>/summary/<YYYY>.parquet) and the months each one covers,
    // read from the key-value metadata `months` (only the file footers are read).
    static async #yearFiles( { connection, folder, lang } ) {
        const pattern = `${folder}/${lang}/summary/*.parquet`
        const { rows: listed } = await ClickstreamQuery.#read( {
            connection,
            sql: `SELECT file FROM glob( ${ClickstreamQuery.#quote( { text: pattern } )} )`
        } )
        const files = listed
            .map( ( row ) => row.file )
            .filter( ( file ) => YEAR_FILE.test( file ) )
        if( files.length === 0 ) {
            return { byMonth: {} }
        }
        const list = files.map( ( file ) => ClickstreamQuery.#quote( { text: file } ) ).join( ', ' )
        const { rows } = await ClickstreamQuery.#read( {
            connection,
            sql: `SELECT file_name, decode( value ) AS months FROM parquet_kv_metadata( [ ${list} ] ) WHERE decode( key ) = 'months'`
        } )
        const byMonth = rows
            .reduce( ( map, row ) => {
                String( row.months )
                    .split( ',' )
                    .forEach( ( month ) => { map[ month ] = row.file_name } )

                return map
            }, {} )

        return { byMonth }
    }


    static #article( { title, lang } ) {
        ArticleTitle.language( { lang } )
        const { title: article, urlLanguage } = ArticleTitle.parse( { input: title } )
        if( urlLanguage !== null && urlLanguage !== lang ) {
            throw new Error( `CS-QUERY-003: the URL points to ${urlLanguage}.wikipedia.org, but lang is ${lang}` )
        }

        return { article }
    }


    // Close titles for a miss: same title in another case, or titles starting with it.
    static async #suggest( { connection, file, article } ) {
        const { rows } = await ClickstreamQuery.#read( {
            connection,
            sql: `SELECT curr, sum( n ) AS clicks FROM read_parquet( ${ClickstreamQuery.#quote( { text: file } )} )
                WHERE starts_with( lower( curr ), lower( $1 ) )
                GROUP BY curr ORDER BY ( lower( curr ) = lower( $1 ) ) DESC, clicks DESC, curr LIMIT ${SUGGESTIONS}`,
            values: [ article ]
        } )
        const suggestions = rows.map( ( row ) => ( { title: row.curr, clicks: Number( row.clicks ) } ) )

        return { suggestions }
    }


    static #category( { prev, type } ) {
        const known = SOURCES[ prev ]
        const category = known !== undefined ? known : ( type === 'link' ? 'wikipediaLinks' : 'wikipediaOther' )

        return { category }
    }


    static #zeroCounts() {
        const counts = CATEGORIES
            .reduce( ( map, key ) => {
                map[ key ] = 0

                return map
            }, {} )

        return counts
    }


    static #available( { months } ) {
        const available = { first: months[ 0 ], last: months[ months.length - 1 ], count: months.length }

        return available
    }


    static #percent( { part, whole } ) {
        const percent = whole === 0 ? 0 : Math.round( part / whole * 1000 ) / 10

        return percent
    }


    static #file( { folder, lang, month } ) {
        const file = `${folder}/${lang}/${month}.parquet`

        return file
    }


    static async #read( { connection, sql, values } ) {
        const reader = values === undefined
            ? await connection.runAndReadAll( sql )
            : await connection.runAndReadAll( sql, values )
        const rows = reader.getRowObjectsJson()

        return { rows }
    }


    static #quote( { text } ) {
        const quoted = `'${String( text ).replaceAll( "'", "''" )}'`

        return quoted
    }


    static #assertConnection( { connection } ) {
        const valid = connection !== null && typeof connection === 'object'
            && typeof connection.runAndReadAll === 'function'
        if( !valid ) {
            throw new Error( 'CS-QUERY-001: connection must be an open DuckDB connection' )
        }
    }


    static #assertFolder( { folder } ) {
        if( typeof folder !== 'string' || !folder.startsWith( '/' ) ) {
            throw new Error( 'CS-QUERY-002: folder must be the absolute path of the Parquet folder' )
        }
    }


    static #assertLimit( { limit } ) {
        if( !Number.isInteger( limit ) || limit < 1 || limit > MAX_LIMIT ) {
            throw new Error( `CS-QUERY-005: limit must be an integer between 1 and ${MAX_LIMIT}` )
        }
    }
}
