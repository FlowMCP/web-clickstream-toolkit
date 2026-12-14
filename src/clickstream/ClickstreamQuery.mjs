import { ArticleTitle } from './ArticleTitle.mjs'


//
// ClickstreamQuery
// ----------------
// Read-only questions against the database of one language that
// ClickstreamDatabase builds: titles once in `articles`, the clicks as numbers in
// `clicks`, sorted by month and inside a month by article. Every method takes an
// open DuckDB connection to that file (dependency injection), so the caller opens
// it read-only and decides memory, threads and file access.
//
// A question first turns the title into its number, then filters the clicks by
// number and month; titles are looked up again only for the rows it returns.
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

const LAYOUT = '1'
const MAX_LIMIT = 500
const SOURCES = [
    [ -1, 'other-search', 'search' ],
    [ -2, 'other-external', 'externalSites' ],
    [ -3, 'other-empty', 'noReferrer' ],
    [ -4, 'other-internal', 'wikimediaProjects' ],
    [ -5, 'other-other', 'other' ]
]
const CATEGORIES = [ 'search', 'externalSites', 'noReferrer', 'wikimediaProjects', 'other', 'wikipediaLinks', 'wikipediaOther' ]
const SUGGESTIONS = 5


export class ClickstreamQuery {
    // The months the database holds, oldest first.
    static async months( { connection, lang } ) {
        ClickstreamQuery.#assertConnection( { connection } )
        ArticleTitle.language( { lang } )
        const { rows: info } = await ClickstreamQuery.#read( { connection, sql: 'SELECT key, value FROM info' } )
        const stored = info
            .reduce( ( map, row ) => {
                map[ row.key ] = row.value

                return map
            }, {} )
        if( stored[ 'lang' ] !== lang ) {
            throw new Error( `CS-QUERY-006: the database holds language ${stored[ 'lang' ]}, not ${lang}` )
        }
        if( stored[ 'layout' ] !== LAYOUT ) {
            throw new Error( `CS-QUERY-007: the database has layout ${stored[ 'layout' ]}, this toolkit reads layout ${LAYOUT}` )
        }
        const { rows } = await ClickstreamQuery.#read( {
            connection,
            sql: "SELECT strftime( month, '%Y-%m' ) AS month FROM months ORDER BY month"
        } )
        const months = rows.map( ( row ) => row.month )

        return { lang, months }
    }


    // Where the readers of one article came from in one month.
    static async articleSources( { connection, lang, month, title, limit } ) {
        ClickstreamQuery.#assertLimit( { limit } )
        const prepared = await ClickstreamQuery.#prepare( { connection, lang, month, title } )
        if( prepared.found === false ) { return prepared }
        const { resolvedMonth, article, id } = prepared
        const { missing } = await ClickstreamQuery.#missing( { connection, lang, month: resolvedMonth, article, id } )
        if( missing !== null ) { return missing }

        const { rows } = await ClickstreamQuery.#read( {
            connection,
            sql: `SELECT prev, type::VARCHAR AS type, n FROM clicks
                WHERE month = ${ClickstreamQuery.#day( { month: resolvedMonth } )} AND curr = ${id}
                ORDER BY n DESC, prev`
        } )
        if( rows.length === 0 ) {
            const { suggestions } = await ClickstreamQuery.#suggest( { connection, month: resolvedMonth, article } )

            return { found: false, missing: 'article', lang, month: resolvedMonth, title: article, suggestions }
        }

        const total = rows.reduce( ( sum, row ) => sum + Number( row.n ), 0 )
        const counts = rows
            .reduce( ( map, row ) => {
                const { category } = ClickstreamQuery.#category( { prev: Number( row.prev ), type: row.type } )
                map[ category ] = map[ category ] + Number( row.n )

                return map
            }, ClickstreamQuery.#zeroCounts() )
        const sources = CATEGORIES
            .reduce( ( map, key ) => {
                map[ key ] = { clicks: counts[ key ], percent: ClickstreamQuery.#percent( { part: counts[ key ], whole: total } ) }

                return map
            }, {} )
        const articleRows = rows.filter( ( row ) => Number( row.prev ) > 0 )
        const shownRows = articleRows.slice( 0, limit )
        const { titles } = await ClickstreamQuery.#titles( { connection, ids: shownRows.map( ( row ) => Number( row.prev ) ) } )
        const top = shownRows
            .map( ( row ) => ( {
                article: titles[ Number( row.prev ) ],
                type: row.type,
                clicks: Number( row.n ),
                percent: ClickstreamQuery.#percent( { part: Number( row.n ), whole: total } )
            } ) )
            .sort( ( a, b ) => b.clicks - a.clicks || a.article.localeCompare( b.article ) )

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
    static async articleHistory( { connection, lang, title, from, to } ) {
        ClickstreamQuery.#assertConnection( { connection } )
        const { article } = ClickstreamQuery.#article( { title, lang } )
        const { months } = await ClickstreamQuery.months( { connection, lang } )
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
        const latest = inRange[ inRange.length - 1 ]
        const { id } = await ClickstreamQuery.#articleId( { connection, article } )
        const notListed = async () => {
            const { suggestions } = await ClickstreamQuery.#suggest( { connection, month: latest, article } )

            return { found: false, missing: 'article', lang, title: article, month: `${first}..${last}`, suggestions }
        }
        if( id === null ) {
            return notListed()
        }

        const sourceColumns = SOURCES
            .map( ( [ sourceId, , key ] ) => `coalesce( sum( n ) FILTER ( WHERE prev = ${sourceId} ), 0 )::BIGINT AS "${key}"` )
            .join( ', ' )
        const { rows } = await ClickstreamQuery.#read( {
            connection,
            sql: `SELECT strftime( month, '%Y-%m' ) AS month, sum( n )::BIGINT AS total, ${sourceColumns},
                    coalesce( sum( n ) FILTER ( WHERE prev > 0 AND type = 'link' ), 0 )::BIGINT AS "wikipediaLinks",
                    coalesce( sum( n ) FILTER ( WHERE prev > 0 AND type <> 'link' ), 0 )::BIGINT AS "wikipediaOther"
                FROM clicks
                WHERE curr = ${id} AND month BETWEEN ${ClickstreamQuery.#day( { month: first } )} AND ${ClickstreamQuery.#day( { month: last } )}
                GROUP BY month ORDER BY month`
        } )
        if( rows.length === 0 ) {
            return notListed()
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
            columns,
            rows: table
        }

        return result
    }


    // Where the readers of one article went next in one month.
    static async nextArticles( { connection, lang, month, title, limit } ) {
        ClickstreamQuery.#assertLimit( { limit } )
        const prepared = await ClickstreamQuery.#prepare( { connection, lang, month, title } )
        if( prepared.found === false ) { return prepared }
        const { resolvedMonth, article, id } = prepared
        const { missing } = await ClickstreamQuery.#missing( { connection, lang, month: resolvedMonth, article, id } )
        if( missing !== null ) { return missing }
        const day = ClickstreamQuery.#day( { month: resolvedMonth } )

        const { rows: viewRows } = await ClickstreamQuery.#read( {
            connection,
            sql: `SELECT coalesce( sum( n ), 0 ) AS views FROM clicks WHERE month = ${day} AND curr = ${id}`
        } )
        const { rows } = await ClickstreamQuery.#read( {
            connection,
            sql: `SELECT curr, type::VARCHAR AS type, n, count(*) OVER () AS targets, sum( n ) OVER () AS clicks_out
                FROM clicks WHERE month = ${day} AND prev = ${id}
                ORDER BY n DESC, curr LIMIT ${limit}`
        } )
        const views = Number( viewRows[ 0 ].views )
        if( views === 0 && rows.length === 0 ) {
            const { suggestions } = await ClickstreamQuery.#suggest( { connection, month: resolvedMonth, article } )

            return { found: false, missing: 'article', lang, month: resolvedMonth, title: article, suggestions }
        }

        const { titles } = await ClickstreamQuery.#titles( { connection, ids: rows.map( ( row ) => Number( row.curr ) ) } )
        const clicksOut = rows.length === 0 ? 0 : Number( rows[ 0 ].clicks_out )
        const next = rows
            .map( ( row ) => ( {
                article: titles[ Number( row.curr ) ],
                type: row.type,
                clicks: Number( row.n ),
                percent: ClickstreamQuery.#percent( { part: Number( row.n ), whole: clicksOut } )
            } ) )
            .sort( ( a, b ) => b.clicks - a.clicks || a.article.localeCompare( b.article ) )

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


    static async #prepare( { connection, lang, month, title } ) {
        ClickstreamQuery.#assertConnection( { connection } )
        const { article } = ClickstreamQuery.#article( { title, lang } )
        const { months } = await ClickstreamQuery.months( { connection, lang } )
        if( months.length === 0 ) {
            return { found: false, missing: 'language', lang, title: article }
        }
        const resolvedMonth = month === 'latest' ? months[ months.length - 1 ] : ArticleTitle.month( { month } ).month
        if( !months.includes( resolvedMonth ) ) {
            return { found: false, missing: 'month', lang, month: resolvedMonth, title: article, available: ClickstreamQuery.#available( { months } ) }
        }
        const { id } = await ClickstreamQuery.#articleId( { connection, article } )

        return { found: true, resolvedMonth, article, id }
    }


    // A title that was never listed in any month has no number.
    static async #missing( { connection, lang, month, article, id } ) {
        if( id !== null ) {
            return { missing: null }
        }
        const { suggestions } = await ClickstreamQuery.#suggest( { connection, month, article } )

        return { missing: { found: false, missing: 'article', lang, month, title: article, suggestions } }
    }


    static async #articleId( { connection, article } ) {
        const { rows } = await ClickstreamQuery.#read( {
            connection,
            sql: 'SELECT id FROM articles WHERE title = $1',
            values: [ article ]
        } )
        const id = rows.length === 0 ? null : Number( rows[ 0 ].id )
        if( id !== null && !Number.isInteger( id ) ) {
            throw new Error( 'CS-QUERY-008: the article table holds an id that is not a whole number' )
        }

        return { id }
    }


    static async #titles( { connection, ids } ) {
        if( ids.length === 0 ) {
            return { titles: {} }
        }
        const valid = ids.every( ( id ) => Number.isInteger( id ) )
        if( !valid ) {
            throw new Error( 'CS-QUERY-008: the click table holds an id that is not a whole number' )
        }
        const { rows } = await ClickstreamQuery.#read( {
            connection,
            sql: `SELECT id, title FROM articles WHERE id IN ( ${ids.join( ', ' )} )`
        } )
        const titles = rows
            .reduce( ( map, row ) => {
                map[ Number( row.id ) ] = row.title

                return map
            }, {} )

        return { titles }
    }


    static #article( { title, lang } ) {
        ArticleTitle.language( { lang } )
        const { title: article, urlLanguage } = ArticleTitle.parse( { input: title } )
        if( urlLanguage !== null && urlLanguage !== lang ) {
            throw new Error( `CS-QUERY-003: the URL points to ${urlLanguage}.wikipedia.org, but lang is ${lang}` )
        }

        return { article }
    }


    // Close titles for a miss that were read in that month: same title in another
    // case first, then titles starting with it, by clicks.
    static async #suggest( { connection, month, article } ) {
        const { rows } = await ClickstreamQuery.#read( {
            connection,
            sql: `SELECT a.title, sum( c.n ) AS clicks
                FROM articles a JOIN clicks c ON c.curr = a.id
                WHERE starts_with( lower( a.title ), lower( $1 ) ) AND c.month = ${ClickstreamQuery.#day( { month } )}
                GROUP BY a.title ORDER BY ( lower( a.title ) = lower( $1 ) ) DESC, clicks DESC, a.title LIMIT ${SUGGESTIONS}`,
            values: [ article ]
        } )
        const suggestions = rows.map( ( row ) => ( { title: row.title, clicks: Number( row.clicks ) } ) )

        return { suggestions }
    }


    static #category( { prev, type } ) {
        const source = SOURCES.find( ( [ sourceId ] ) => sourceId === prev )
        const category = source !== undefined ? source[ 2 ] : ( type === 'link' ? 'wikipediaLinks' : 'wikipediaOther' )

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


    // month is checked as YYYY-MM before it reaches here.
    static #day( { month } ) {
        const day = `DATE '${month}-01'`

        return day
    }


    static async #read( { connection, sql, values } ) {
        const reader = values === undefined
            ? await connection.runAndReadAll( sql )
            : await connection.runAndReadAll( sql, values )
        const rows = reader.getRowObjectsJson()

        return { rows }
    }


    static #assertConnection( { connection } ) {
        const valid = connection !== null && typeof connection === 'object'
            && typeof connection.runAndReadAll === 'function'
        if( !valid ) {
            throw new Error( 'CS-QUERY-001: connection must be an open DuckDB connection' )
        }
    }


    static #assertLimit( { limit } ) {
        if( !Number.isInteger( limit ) || limit < 1 || limit > MAX_LIMIT ) {
            throw new Error( `CS-QUERY-005: limit must be an integer between 1 and ${MAX_LIMIT}` )
        }
    }
}
