import { describe, it } from 'node:test'
import { strict as assert } from 'node:assert'
import { ClickstreamQuery } from '../../src/clickstream/ClickstreamQuery.mjs'
import { createFakeConnection } from '../helpers/fake-connection.mjs'


const FOLDER = '/data/clickstream'
const GLOB = [ /FROM glob/, [ { file: `${FOLDER}/de/2026-11.parquet` }, { file: `${FOLDER}/de/2026-09.parquet` }, { file: `${FOLDER}/de/2026-10.parquet` } ] ]
const SOURCES = [
    { prev: 'other-search', type: 'external', n: '600' },
    { prev: 'Mauerfall', type: 'link', n: '200' },
    { prev: 'other-empty', type: 'external', n: '100' },
    { prev: 'other-external', type: 'external', n: '50' },
    { prev: 'Berlin', type: 'other', n: '30' },
    { prev: 'other-internal', type: 'external', n: '12' },
    { prev: 'other-other', type: 'external', n: '8' }
]


describe( 'ClickstreamQuery.months', () => {
    it( 'lists the months of a language in order, ignoring other files', () => {
        const connection = createFakeConnection( { rules: [ [ /FROM glob/, [ { file: `${FOLDER}/de/2026-11.parquet` }, { file: `${FOLDER}/de/notes.parquet` }, { file: `${FOLDER}/de/2026-10.parquet` } ] ] ] } )

        return ClickstreamQuery.months( { connection, folder: FOLDER, lang: 'de' } )
            .then( ( { months } ) => {
                assert.deepEqual( months, [ '2026-10', '2026-11' ] )
                assert.match( connection.statements[ 0 ].sql, /\/data\/clickstream\/de\/\*\.parquet/ )
            } )
    } )

    it( 'checks connection, folder and language', async () => {
        await assert.rejects( ClickstreamQuery.months( { connection: null, folder: FOLDER, lang: 'de' } ), /CS-QUERY-001/ )
        await assert.rejects( ClickstreamQuery.months( { connection: createFakeConnection(), folder: 'relative', lang: 'de' } ), /CS-QUERY-002/ )
        await assert.rejects( ClickstreamQuery.months( { connection: createFakeConnection(), folder: FOLDER, lang: 'x/y' } ), /CS-TITLE-006/ )
    } )
} )


describe( 'ClickstreamQuery.articleSources', () => {
    it( 'splits the readers into source categories with percentages', async () => {
        const connection = createFakeConnection( { rules: [ GLOB, [ /WHERE curr = \$1 ORDER BY/, SOURCES ] ] } )
        const result = await ClickstreamQuery.articleSources( { connection, folder: FOLDER, lang: 'de', month: '2026-11', title: 'Berliner Mauer', limit: 1 } )
        assert.equal( result.found, true )
        assert.equal( result.title, 'Berliner_Mauer' )
        assert.equal( result.total, 1000 )
        assert.deepEqual( result.sources.search, { clicks: 600, percent: 60 } )
        assert.equal( result.sources.wikipediaLinks.clicks, 200 )
        assert.equal( result.sources.wikipediaOther.clicks, 30 )
        assert.equal( result.sources.noReferrer.clicks, 100 )
        assert.equal( result.sources.externalSites.clicks, 50 )
        assert.equal( result.sources.wikimediaProjects.clicks, 12 )
        assert.equal( result.sources.other.clicks, 8 )
        assert.deepEqual( result.referringArticles, { count: 2, shown: 1, top: [ { article: 'Mauerfall', type: 'link', clicks: 200, percent: 20 } ] } )
        const query = connection.statements.find( ( statement ) => /WHERE curr = \$1/.test( statement.sql ) )
        assert.deepEqual( query.values, [ 'Berliner_Mauer' ] )
        assert.match( query.sql, /de\/2026-11\.parquet/ )
    } )

    it( 'resolves latest to the newest month', async () => {
        const connection = createFakeConnection( { rules: [ GLOB, [ /WHERE curr = \$1 ORDER BY/, SOURCES ] ] } )
        const result = await ClickstreamQuery.articleSources( { connection, folder: FOLDER, lang: 'de', month: 'latest', title: 'Berliner Mauer', limit: 5 } )
        assert.equal( result.month, '2026-11' )
    } )

    it( 'reports a language without files', async () => {
        const connection = createFakeConnection( { rules: [ [ /FROM glob/, [] ] ] } )
        const result = await ClickstreamQuery.articleSources( { connection, folder: FOLDER, lang: 'en', month: 'latest', title: 'Berlin', limit: 5 } )
        assert.deepEqual( result, { found: false, missing: 'language', lang: 'en', title: 'Berlin' } )
    } )

    it( 'reports a month that is not loaded with the available range', async () => {
        const connection = createFakeConnection( { rules: [ GLOB ] } )
        const result = await ClickstreamQuery.articleSources( { connection, folder: FOLDER, lang: 'de', month: '2017-11', title: 'Berlin', limit: 5 } )
        assert.equal( result.missing, 'month' )
        assert.deepEqual( result.available, { first: '2026-09', last: '2026-11', count: 3 } )
    } )

    it( 'reports a missing article with suggestions', async () => {
        const connection = createFakeConnection( { rules: [ GLOB, [ /starts_with/, [ { curr: 'Berliner_Mauer', clicks: '900' } ] ], [ /WHERE curr = \$1 ORDER BY/, [] ] ] } )
        const result = await ClickstreamQuery.articleSources( { connection, folder: FOLDER, lang: 'de', month: '2026-11', title: 'Berliner mauer', limit: 5 } )
        assert.equal( result.found, false )
        assert.equal( result.missing, 'article' )
        assert.deepEqual( result.suggestions, [ { title: 'Berliner_Mauer', clicks: 900 } ] )
    } )

    it( 'refuses a URL of another language', async () => {
        const connection = createFakeConnection( { rules: [ GLOB ] } )
        await assert.rejects(
            ClickstreamQuery.articleSources( { connection, folder: FOLDER, lang: 'de', month: 'latest', title: 'https://en.wikipedia.org/wiki/Berlin', limit: 5 } ),
            /CS-QUERY-003/
        )
    } )

    it( 'checks the limit and the month form', async () => {
        const connection = createFakeConnection( { rules: [ GLOB ] } )
        await assert.rejects( ClickstreamQuery.articleSources( { connection, folder: FOLDER, lang: 'de', month: 'latest', title: 'Berlin', limit: 0 } ), /CS-QUERY-005/ )
        await assert.rejects( ClickstreamQuery.articleSources( { connection, folder: FOLDER, lang: 'de', month: 'latest', title: 'Berlin', limit: 501 } ), /CS-QUERY-005/ )
        await assert.rejects( ClickstreamQuery.articleSources( { connection, folder: FOLDER, lang: 'de', month: 'November', title: 'Berlin', limit: 5 } ), /CS-TITLE-007/ )
    } )
} )


describe( 'ClickstreamQuery.articleHistory', () => {
    const HISTORY = [
        { month: '2026-09', total: '1000', search: '600', externalSites: '50', noReferrer: '100', wikimediaProjects: '0', other: '0', wikipediaLinks: '250', wikipediaOther: '0' },
        { month: '2026-11', total: '3000', search: '1500', externalSites: '0', noReferrer: '500', wikimediaProjects: '0', other: '0', wikipediaLinks: '1000', wikipediaOther: '0' }
    ]

    it( 'returns one row per loaded month, zero where the article is not listed', async () => {
        const connection = createFakeConnection( { rules: [ GLOB, [ /GROUP BY month/, HISTORY ] ] } )
        const result = await ClickstreamQuery.articleHistory( { connection, folder: FOLDER, lang: 'de', title: 'Berlin', from: 'first', to: 'latest' } )
        assert.equal( result.found, true )
        assert.equal( result.from, '2026-09' )
        assert.equal( result.to, '2026-11' )
        assert.deepEqual( result.columns, [ 'month', 'total', 'search', 'externalSites', 'noReferrer', 'wikimediaProjects', 'other', 'wikipediaLinks', 'wikipediaOther', 'searchPercent' ] )
        assert.deepEqual( result.rows[ 0 ], [ '2026-09', 1000, 600, 50, 100, 0, 0, 250, 0, 60 ] )
        assert.deepEqual( result.rows[ 1 ], [ '2026-10', 0, 0, 0, 0, 0, 0, 0, 0, 0 ] )
        assert.deepEqual( result.summary, {
            monthsLoaded: 3, monthsListed: 2, firstListed: '2026-09', lastListed: '2026-11',
            totalClicks: 4000, searchClicks: 2100, searchPercent: 52.5, peakMonth: '2026-11', peakClicks: 3000
        } )
        const query = connection.statements.find( ( statement ) => /GROUP BY month/.test( statement.sql ) )
        assert.equal( ( query.sql.match( /\.parquet'/g ) || [] ).length, 3 )
    } )

    it( 'limits the files to the requested range', async () => {
        const connection = createFakeConnection( { rules: [ GLOB, [ /GROUP BY month/, [ HISTORY[ 1 ] ] ] ] } )
        const result = await ClickstreamQuery.articleHistory( { connection, folder: FOLDER, lang: 'de', title: 'Berlin', from: '2026-10', to: '2026-11' } )
        assert.equal( result.summary.monthsLoaded, 2 )
        assert.equal( result.rows.length, 2 )
    } )

    it( 'reports no loaded month in the range, an empty language and a reversed range', async () => {
        const connection = createFakeConnection( { rules: [ GLOB ] } )
        const outside = await ClickstreamQuery.articleHistory( { connection, folder: FOLDER, lang: 'de', title: 'Berlin', from: '2018-01', to: '2018-12' } )
        assert.equal( outside.missing, 'month' )
        assert.equal( outside.available.count, 3 )
        const empty = await ClickstreamQuery.articleHistory( { connection: createFakeConnection( { rules: [ [ /FROM glob/, [] ] ] } ), folder: FOLDER, lang: 'de', title: 'Berlin', from: 'first', to: 'latest' } )
        assert.equal( empty.missing, 'language' )
        await assert.rejects( ClickstreamQuery.articleHistory( { connection, folder: FOLDER, lang: 'de', title: 'Berlin', from: '2026-11', to: '2026-09' } ), /CS-QUERY-004/ )
        await assert.rejects( ClickstreamQuery.articleHistory( { connection: {}, folder: FOLDER, lang: 'de', title: 'Berlin', from: 'first', to: 'latest' } ), /CS-QUERY-001/ )
    } )

    it( 'reports an article listed in no month, with suggestions from the newest month', async () => {
        const connection = createFakeConnection( { rules: [ GLOB, [ /GROUP BY month/, [] ], [ /starts_with/, [] ] ] } )
        const result = await ClickstreamQuery.articleHistory( { connection, folder: FOLDER, lang: 'de', title: 'Gibtsnicht', from: 'first', to: 'latest' } )
        assert.equal( result.missing, 'article' )
        assert.deepEqual( result.suggestions, [] )
        const suggest = connection.statements.find( ( statement ) => /starts_with/.test( statement.sql ) )
        assert.match( suggest.sql, /2026-11\.parquet/ )
    } )
} )


describe( 'ClickstreamQuery.nextArticles', () => {
    it( 'lists where readers went next with click-through', async () => {
        const connection = createFakeConnection( { rules: [
            GLOB,
            [ /AS views/, [ { views: '1000' } ] ],
            [ /OVER \(\)/, [ { curr: 'Mauerfall', type: 'link', n: '150', targets: '3', clicks_out: '300' }, { curr: 'DDR', type: 'link', n: '100', targets: '3', clicks_out: '300' } ] ]
        ] } )
        const result = await ClickstreamQuery.nextArticles( { connection, folder: FOLDER, lang: 'de', month: 'latest', title: 'Berliner Mauer', limit: 2 } )
        assert.equal( result.views, 1000 )
        assert.equal( result.clicksOut, 300 )
        assert.equal( result.clickThroughPercent, 30 )
        assert.equal( result.targetCount, 3 )
        assert.deepEqual( result.next[ 0 ], { article: 'Mauerfall', type: 'link', clicks: 150, percent: 50 } )
        const query = connection.statements.find( ( statement ) => /OVER \(\)/.test( statement.sql ) )
        assert.match( query.sql, /LIMIT 2/ )
    } )

    it( 'returns an article without outgoing clicks as found', async () => {
        const connection = createFakeConnection( { rules: [ GLOB, [ /AS views/, [ { views: '40' } ] ], [ /OVER \(\)/, [] ] ] } )
        const result = await ClickstreamQuery.nextArticles( { connection, folder: FOLDER, lang: 'de', month: '2026-10', title: 'Klein', limit: 5 } )
        assert.equal( result.found, true )
        assert.equal( result.clicksOut, 0 )
        assert.equal( result.targetCount, 0 )
        assert.deepEqual( result.next, [] )
    } )

    it( 'reports a missing article and passes month problems through', async () => {
        const connection = createFakeConnection( { rules: [ GLOB, [ /AS views/, [ { views: '0' } ] ], [ /OVER \(\)/, [] ], [ /starts_with/, [ { curr: 'Kleinstadt', clicks: '12' } ] ] ] } )
        const result = await ClickstreamQuery.nextArticles( { connection, folder: FOLDER, lang: 'de', month: '2026-10', title: 'Klein', limit: 5 } )
        assert.equal( result.missing, 'article' )
        assert.equal( result.suggestions[ 0 ].title, 'Kleinstadt' )
        const month = await ClickstreamQuery.nextArticles( { connection, folder: FOLDER, lang: 'de', month: '2020-01', title: 'Klein', limit: 5 } )
        assert.equal( month.missing, 'month' )
    } )
} )


describe( 'ClickstreamQuery.articleHistory with year files', () => {
    const YEAR_GLOB = [ /summary\/\*\.parquet/, [ { file: `${FOLDER}/de/summary/2026.parquet` }, { file: `${FOLDER}/de/summary/notes.txt` } ] ]
    const ROWS = [
        { month: '2026-09', total: '1000', search: '600', externalSites: '50', noReferrer: '100', wikimediaProjects: '0', other: '0', wikipediaLinks: '250', wikipediaOther: '0' },
        { month: '2026-11', total: '3000', search: '1500', externalSites: '0', noReferrer: '500', wikimediaProjects: '0', other: '0', wikipediaLinks: '1000', wikipediaOther: '0' }
    ]

    it( 'reads covered months from the year file and the others from month files', async () => {
        const connection = createFakeConnection( { rules: [
            YEAR_GLOB,
            [ /parquet_kv_metadata/, [ { file_name: `${FOLDER}/de/summary/2026.parquet`, months: '2026-09,2026-10' } ] ],
            GLOB,
            [ /ORDER BY month/, ROWS ]
        ] } )
        const result = await ClickstreamQuery.articleHistory( { connection, folder: FOLDER, lang: 'de', title: 'Berlin', from: 'first', to: 'latest' } )
        assert.deepEqual( result.readFrom, { yearFiles: 1, monthFiles: 1 } )
        assert.equal( result.summary.totalClicks, 4000 )
        const query = connection.statements.find( ( statement ) => /ORDER BY month/.test( statement.sql ) )
        assert.match( query.sql, /summary\/2026\.parquet' \] \)\s+WHERE curr = \$1 AND month IN \( '2026-09', '2026-10' \)/ )
        assert.match( query.sql, /UNION ALL/ )
        assert.match( query.sql, /de\/2026-11\.parquet' \] \) WHERE curr = \$1 GROUP BY month/ )
        const kv = connection.statements.find( ( statement ) => /parquet_kv_metadata/.test( statement.sql ) )
        assert.doesNotMatch( kv.sql, /notes\.txt/ )
    } )

    it( 'needs no month file when the year file covers the whole range', async () => {
        const connection = createFakeConnection( { rules: [
            YEAR_GLOB,
            [ /parquet_kv_metadata/, [ { file_name: `${FOLDER}/de/summary/2026.parquet`, months: '2026-09,2026-10,2026-11' } ] ],
            GLOB,
            [ /ORDER BY month/, ROWS ]
        ] } )
        const result = await ClickstreamQuery.articleHistory( { connection, folder: FOLDER, lang: 'de', title: 'Berlin', from: 'first', to: 'latest' } )
        assert.deepEqual( result.readFrom, { yearFiles: 1, monthFiles: 0 } )
        const query = connection.statements.find( ( statement ) => /ORDER BY month/.test( statement.sql ) )
        assert.doesNotMatch( query.sql, /UNION ALL/ )
    } )
} )
