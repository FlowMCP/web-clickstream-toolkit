import { describe, it } from 'node:test'
import { strict as assert } from 'node:assert'
import { ClickstreamQuery } from '../../src/clickstream/ClickstreamQuery.mjs'
import { createFakeConnection } from '../helpers/fake-connection.mjs'


const INFO = [ /FROM info/, [ { key: 'lang', value: 'de' }, { key: 'layout', value: '1' } ] ]
const MONTHS = [ /FROM months ORDER BY month/, [ { month: '2026-09' }, { month: '2026-10' }, { month: '2026-11' } ] ]
const ID = [ /FROM articles WHERE title = \$1/, [ { id: 7 } ] ]
const NO_ID = [ /FROM articles WHERE title = \$1/, [] ]
const TITLES = [ /FROM articles WHERE id IN/, [ { id: 20, title: 'Mauerfall' }, { id: 21, title: 'Berlin' }, { id: 30, title: 'DDR' }, { id: 31, title: 'Grenze' } ] ]
const SOURCE_ROWS = [
    { prev: -1, type: 'external', n: 600 },
    { prev: 20, type: 'link', n: 200 },
    { prev: -3, type: 'external', n: 100 },
    { prev: -2, type: 'external', n: 50 },
    { prev: 21, type: 'other', n: 30 },
    { prev: -4, type: 'external', n: 12 },
    { prev: -5, type: 'external', n: 8 }
]
const SOURCES = [ /AND curr = 7\s+ORDER BY n DESC, prev/, SOURCE_ROWS ]
const BASE = { lang: 'de', month: '2026-11', title: 'Berliner Mauer', limit: 5 }

const sqlMatching = ( { connection, pattern } ) => connection.statements.find( ( statement ) => pattern.test( statement.sql ) )


describe( 'ClickstreamQuery.months', () => {
    it( 'lists the months of the database in order', async () => {
        const connection = createFakeConnection( { rules: [ INFO, MONTHS ] } )
        const result = await ClickstreamQuery.months( { connection, lang: 'de' } )
        assert.deepEqual( result, { lang: 'de', months: [ '2026-09', '2026-10', '2026-11' ] } )
    } )

    it( 'refuses a database of another language or layout', async () => {
        const english = createFakeConnection( { rules: [ [ /FROM info/, [ { key: 'lang', value: 'en' }, { key: 'layout', value: '1' } ] ] ] } )
        await assert.rejects( ClickstreamQuery.months( { connection: english, lang: 'de' } ), /CS-QUERY-006: .*language en, not de/ )
        const older = createFakeConnection( { rules: [ [ /FROM info/, [ { key: 'lang', value: 'de' }, { key: 'layout', value: '0' } ] ] ] } )
        await assert.rejects( ClickstreamQuery.months( { connection: older, lang: 'de' } ), /CS-QUERY-007/ )
    } )

    it( 'checks connection and language', async () => {
        await assert.rejects( ClickstreamQuery.months( { connection: null, lang: 'de' } ), /CS-QUERY-001/ )
        await assert.rejects( ClickstreamQuery.months( { connection: createFakeConnection(), lang: 'x/y' } ), /CS-TITLE-006/ )
    } )
} )


describe( 'ClickstreamQuery.articleSources', () => {
    it( 'splits the readers into source categories and names the top referring articles', async () => {
        const connection = createFakeConnection( { rules: [ INFO, MONTHS, ID, SOURCES, TITLES ] } )
        const result = await ClickstreamQuery.articleSources( Object.assign( { connection }, BASE, { limit: 1 } ) )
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
        assert.deepEqual( sqlMatching( { connection, pattern: /WHERE title = \$1/ } ).values, [ 'Berliner_Mauer' ] )
        assert.match( sqlMatching( { connection, pattern: /AND curr = 7/ } ).sql, /WHERE month = DATE '2026-11-01' AND curr = 7/ )
        assert.match( sqlMatching( { connection, pattern: /WHERE id IN/ } ).sql, /WHERE id IN \( 20 \)/ )
    } )

    it( 'resolves latest to the newest month', async () => {
        const connection = createFakeConnection( { rules: [ INFO, MONTHS, ID, SOURCES, TITLES ] } )
        const result = await ClickstreamQuery.articleSources( Object.assign( { connection }, BASE, { month: 'latest' } ) )
        assert.equal( result.month, '2026-11' )
        assert.deepEqual( result.referringArticles.top.map( ( row ) => row.article ), [ 'Mauerfall', 'Berlin' ] )
    } )

    it( 'reports a database without months and a month that is not loaded', async () => {
        const empty = createFakeConnection( { rules: [ INFO, [ /FROM months/, [] ] ] } )
        const none = await ClickstreamQuery.articleSources( Object.assign( { connection: empty }, BASE ) )
        assert.deepEqual( none, { found: false, missing: 'language', lang: 'de', title: 'Berliner_Mauer' } )
        const connection = createFakeConnection( { rules: [ INFO, MONTHS ] } )
        const result = await ClickstreamQuery.articleSources( Object.assign( { connection }, BASE, { month: '2017-11' } ) )
        assert.equal( result.missing, 'month' )
        assert.deepEqual( result.available, { first: '2026-09', last: '2026-11', count: 3 } )
    } )

    it( 'reports a title that was never listed, with suggestions of that month', async () => {
        const connection = createFakeConnection( { rules: [ INFO, MONTHS, NO_ID, [ /starts_with/, [ { title: 'Berliner_Mauer', clicks: '900' } ] ] ] } )
        const result = await ClickstreamQuery.articleSources( Object.assign( { connection }, BASE, { title: 'Berliner mauer' } ) )
        assert.deepEqual( result, {
            found: false, missing: 'article', lang: 'de', month: '2026-11', title: 'Berliner_mauer',
            suggestions: [ { title: 'Berliner_Mauer', clicks: 900 } ]
        } )
        const suggest = sqlMatching( { connection, pattern: /starts_with/ } )
        assert.match( suggest.sql, /c\.month = DATE '2026-11-01'/ )
        assert.deepEqual( suggest.values, [ 'Berliner_mauer' ] )
    } )

    it( 'reports a known title without rows in that month', async () => {
        const connection = createFakeConnection( { rules: [ INFO, MONTHS, ID, [ /AND curr = 7/, [] ], [ /starts_with/, [] ] ] } )
        const result = await ClickstreamQuery.articleSources( Object.assign( { connection }, BASE ) )
        assert.equal( result.missing, 'article' )
        assert.deepEqual( result.suggestions, [] )
    } )

    it( 'refuses a URL of another language, a bad limit, a bad month and a broken id', async () => {
        const connection = createFakeConnection( { rules: [ INFO, MONTHS, ID ] } )
        await assert.rejects( ClickstreamQuery.articleSources( Object.assign( { connection }, BASE, { title: 'https://en.wikipedia.org/wiki/Berlin' } ) ), /CS-QUERY-003/ )
        await assert.rejects( ClickstreamQuery.articleSources( Object.assign( { connection }, BASE, { limit: 0 } ) ), /CS-QUERY-005/ )
        await assert.rejects( ClickstreamQuery.articleSources( Object.assign( { connection }, BASE, { limit: 501 } ) ), /CS-QUERY-005/ )
        await assert.rejects( ClickstreamQuery.articleSources( Object.assign( { connection }, BASE, { month: 'November' } ) ), /CS-TITLE-007/ )
        const broken = createFakeConnection( { rules: [ INFO, MONTHS, [ /WHERE title = \$1/, [ { id: 7.5 } ] ] ] } )
        await assert.rejects( ClickstreamQuery.articleSources( Object.assign( { connection: broken }, BASE ) ), /CS-QUERY-008/ )
        const brokenPrev = createFakeConnection( { rules: [ INFO, MONTHS, ID, [ /AND curr = 7/, [ { prev: 1.5, type: 'link', n: 10 } ] ] ] } )
        await assert.rejects( ClickstreamQuery.articleSources( Object.assign( { connection: brokenPrev }, BASE ) ), /CS-QUERY-008/ )
    } )
} )


describe( 'ClickstreamQuery.articleHistory', () => {
    const HISTORY = [
        { month: '2026-09', total: '1000', search: '600', externalSites: '50', noReferrer: '100', wikimediaProjects: '0', other: '0', wikipediaLinks: '250', wikipediaOther: '0' },
        { month: '2026-11', total: '3000', search: '1500', externalSites: '0', noReferrer: '500', wikimediaProjects: '0', other: '0', wikipediaLinks: '1000', wikipediaOther: '0' }
    ]
    const ARGS = { lang: 'de', title: 'Berlin', from: 'first', to: 'latest' }

    it( 'returns one row per loaded month, zero where the article is not listed', async () => {
        const connection = createFakeConnection( { rules: [ INFO, MONTHS, ID, [ /GROUP BY month ORDER BY month/, HISTORY ] ] } )
        const result = await ClickstreamQuery.articleHistory( Object.assign( { connection }, ARGS ) )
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
        const query = sqlMatching( { connection, pattern: /GROUP BY month/ } )
        assert.match( query.sql, /WHERE curr = 7 AND month BETWEEN DATE '2026-09-01' AND DATE '2026-11-01'/ )
        assert.match( query.sql, /FILTER \( WHERE prev = -1 \), 0 \)::BIGINT AS "search"/ )
        assert.match( query.sql, /FILTER \( WHERE prev > 0 AND type = 'link' \)/ )
    } )

    it( 'limits the months to the requested range', async () => {
        const connection = createFakeConnection( { rules: [ INFO, MONTHS, ID, [ /GROUP BY month/, [ HISTORY[ 1 ] ] ] ] } )
        const result = await ClickstreamQuery.articleHistory( Object.assign( { connection }, ARGS, { from: '2026-10', to: '2026-11' } ) )
        assert.equal( result.summary.monthsLoaded, 2 )
        assert.equal( result.rows.length, 2 )
    } )

    it( 'reports no loaded month in the range, an empty database and a reversed range', async () => {
        const connection = createFakeConnection( { rules: [ INFO, MONTHS ] } )
        const outside = await ClickstreamQuery.articleHistory( Object.assign( { connection }, ARGS, { from: '2018-01', to: '2018-12' } ) )
        assert.equal( outside.missing, 'month' )
        assert.equal( outside.available.count, 3 )
        const empty = await ClickstreamQuery.articleHistory( Object.assign( { connection: createFakeConnection( { rules: [ INFO ] } ) }, ARGS ) )
        assert.equal( empty.missing, 'language' )
        await assert.rejects( ClickstreamQuery.articleHistory( Object.assign( { connection }, ARGS, { from: '2026-11', to: '2026-09' } ) ), /CS-QUERY-004/ )
        await assert.rejects( ClickstreamQuery.articleHistory( Object.assign( { connection: {} }, ARGS ) ), /CS-QUERY-001/ )
    } )

    it( 'reports an article never listed or not listed in the range, with suggestions from the newest month of the range', async () => {
        const unknown = createFakeConnection( { rules: [ INFO, MONTHS, NO_ID, [ /starts_with/, [] ] ] } )
        const never = await ClickstreamQuery.articleHistory( Object.assign( { connection: unknown }, ARGS, { title: 'Gibtsnicht' } ) )
        assert.equal( never.missing, 'article' )
        assert.equal( never.month, '2026-09..2026-11' )
        assert.match( sqlMatching( { connection: unknown, pattern: /starts_with/ } ).sql, /DATE '2026-11-01'/ )
        const quiet = createFakeConnection( { rules: [ INFO, MONTHS, ID, [ /GROUP BY month/, [] ], [ /starts_with/, [] ] ] } )
        const result = await ClickstreamQuery.articleHistory( Object.assign( { connection: quiet }, ARGS, { to: '2026-10' } ) )
        assert.equal( result.missing, 'article' )
        assert.match( sqlMatching( { connection: quiet, pattern: /starts_with/ } ).sql, /DATE '2026-10-01'/ )
    } )
} )


describe( 'ClickstreamQuery.nextArticles', () => {
    const TARGETS = [ /AS clicks_out/, [ { curr: 31, type: 'other', n: 100, targets: '3', clicks_out: '300' }, { curr: 30, type: 'link', n: 100, targets: '3', clicks_out: '300' } ] ]

    it( 'lists where readers went next with click-through, titles resolved', async () => {
        const connection = createFakeConnection( { rules: [ INFO, MONTHS, ID, [ /AS views/, [ { views: '1000' } ] ], TARGETS, TITLES ] } )
        const result = await ClickstreamQuery.nextArticles( Object.assign( { connection }, BASE, { month: 'latest', limit: 2 } ) )
        assert.equal( result.views, 1000 )
        assert.equal( result.clicksOut, 300 )
        assert.equal( result.clickThroughPercent, 30 )
        assert.equal( result.targetCount, 3 )
        assert.equal( result.shown, 2 )
        assert.deepEqual( result.next, [
            { article: 'DDR', type: 'link', clicks: 100, percent: 33.3 },
            { article: 'Grenze', type: 'other', clicks: 100, percent: 33.3 }
        ] )
        const query = sqlMatching( { connection, pattern: /AS clicks_out/ } )
        assert.match( query.sql, /WHERE month = DATE '2026-11-01' AND prev = 7/ )
        assert.match( query.sql, /LIMIT 2/ )
    } )

    it( 'returns an article without outgoing clicks as found', async () => {
        const connection = createFakeConnection( { rules: [ INFO, MONTHS, ID, [ /AS views/, [ { views: '40' } ] ], [ /AS clicks_out/, [] ] ] } )
        const result = await ClickstreamQuery.nextArticles( Object.assign( { connection }, BASE, { month: '2026-10' } ) )
        assert.equal( result.found, true )
        assert.equal( result.clicksOut, 0 )
        assert.equal( result.targetCount, 0 )
        assert.deepEqual( result.next, [] )
        assert.ok( !connection.statements.some( ( statement ) => /WHERE id IN/.test( statement.sql ) ) )
    } )

    it( 'reports a missing article and passes month problems through', async () => {
        const quiet = createFakeConnection( { rules: [ INFO, MONTHS, ID, [ /AS views/, [ { views: '0' } ] ], [ /AS clicks_out/, [] ], [ /starts_with/, [ { title: 'Kleinstadt', clicks: '12' } ] ] ] } )
        const result = await ClickstreamQuery.nextArticles( Object.assign( { connection: quiet }, BASE, { month: '2026-10', title: 'Klein' } ) )
        assert.equal( result.missing, 'article' )
        assert.equal( result.suggestions[ 0 ].title, 'Kleinstadt' )
        const unknown = createFakeConnection( { rules: [ INFO, MONTHS, NO_ID, [ /starts_with/, [] ] ] } )
        const never = await ClickstreamQuery.nextArticles( Object.assign( { connection: unknown }, BASE ) )
        assert.equal( never.missing, 'article' )
        const month = await ClickstreamQuery.nextArticles( Object.assign( { connection: quiet }, BASE, { month: '2020-01' } ) )
        assert.equal( month.missing, 'month' )
        await assert.rejects( ClickstreamQuery.nextArticles( Object.assign( { connection: quiet }, BASE, { limit: 1.5 } ) ), /CS-QUERY-005/ )
    } )
} )
