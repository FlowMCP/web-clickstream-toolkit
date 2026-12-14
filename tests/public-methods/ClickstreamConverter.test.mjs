import { describe, it } from 'node:test'
import { strict as assert } from 'node:assert'
import { ClickstreamConverter } from '../../src/clickstream/ClickstreamConverter.mjs'
import { createFakeConnection } from '../helpers/fake-connection.mjs'


const SOURCE_ROW = { rows: '4', clicks: '100', articles: '2', min_clicks: '11', empty_fields: '0', unknown_types: '0' }
const PARQUET_ROW = {
    rows: '4', clicks: '100', articles: '2',
    type_link: '30', type_external: '60', type_other: '10',
    source_search: '40', source_externalSites: '10', source_noReferrer: '10', source_wikimediaProjects: '0', source_other: '0', source_articles: '40'
}
const BASE = { source: '/raw/de/clickstream-dewiki-2026-11.tsv.gz', target: "/out/de/2026-11.parquet.part", lang: 'de', month: '2026-11', rowGroupSize: 122880 }

const connectionWith = ( { source = SOURCE_ROW, parquet = PARQUET_ROW, failOn = null } = {} ) => createFakeConnection( {
    rules: [ [ /empty_fields/, [ source ] ], [ /source_articles/, [ parquet ] ] ],
    failOn
} )


describe( 'ClickstreamConverter.convertMonth', () => {
    it( 'writes the month sorted by article and returns the checked counts', async () => {
        const connection = connectionWith()
        const result = await ClickstreamConverter.convertMonth( Object.assign( { connection }, BASE ) )
        assert.deepEqual( result, {
            lang: 'de', month: '2026-11', rows: 4, clicks: 100, articles: 2, minClicks: 11,
            byType: { link: 30, external: 60, other: 10 },
            bySource: { search: 40, externalSites: 10, noReferrer: 10, wikimediaProjects: 0, other: 0, articles: 40 }
        } )
        const copy = connection.statements.find( ( statement ) => /^COPY/.test( statement.sql ) )
        assert.match( copy.sql, /'2026-11' AS month, 'de' AS lang/ )
        assert.match( copy.sql, /ORDER BY curr, n DESC, prev/ )
        assert.match( copy.sql, /COMPRESSION zstd, ROW_GROUP_SIZE 122880/ )
        assert.match( copy.sql, /quote = '', escape = ''/ )
    } )

    it( 'escapes quotes in paths', async () => {
        const connection = connectionWith()
        await ClickstreamConverter.convertMonth( Object.assign( { connection }, BASE, { target: "/out/it's/2026-11.parquet.part" } ) )
        const copy = connection.statements.find( ( statement ) => /^COPY/.test( statement.sql ) )
        assert.match( copy.sql, /'\/out\/it''s\/2026-11\.parquet\.part'/ )
    } )

    it( 'fails when the written file does not match the source', async () => {
        const connection = connectionWith( { parquet: Object.assign( {}, PARQUET_ROW, { rows: '3', clicks: '90' } ) } )
        await assert.rejects( ClickstreamConverter.convertMonth( Object.assign( { connection }, BASE ) ), /CS-BUILD-008: .*rows 4 -> 3, clicks 100 -> 90/ )
    } )

    it( 'fails on an empty source, empty fields and unknown types', async () => {
        const empty = connectionWith( { source: Object.assign( {}, SOURCE_ROW, { rows: '0', min_clicks: null } ) } )
        await assert.rejects( ClickstreamConverter.convertMonth( Object.assign( { connection: empty }, BASE ) ), /CS-BUILD-005/ )
        const holes = connectionWith( { source: Object.assign( {}, SOURCE_ROW, { empty_fields: '2' } ) } )
        await assert.rejects( ClickstreamConverter.convertMonth( Object.assign( { connection: holes }, BASE ) ), /CS-BUILD-006/ )
        const types = connectionWith( { source: Object.assign( {}, SOURCE_ROW, { unknown_types: '1' } ) } )
        await assert.rejects( ClickstreamConverter.convertMonth( Object.assign( { connection: types }, BASE ) ), /CS-BUILD-007/ )
    } )

    it( 'passes a DuckDB error through', async () => {
        const connection = connectionWith( { failOn: /^COPY/ } )
        await assert.rejects( ClickstreamConverter.convertMonth( Object.assign( { connection }, BASE ) ), /fake failure/ )
    } )

    it( 'checks its arguments', async () => {
        const connection = connectionWith()
        await assert.rejects( ClickstreamConverter.convertMonth( Object.assign( {}, BASE, { connection: { run: () => {} } } ) ), /CS-BUILD-001/ )
        await assert.rejects( ClickstreamConverter.convertMonth( Object.assign( { connection }, BASE, { source: '' } ) ), /CS-BUILD-002/ )
        await assert.rejects( ClickstreamConverter.convertMonth( Object.assign( { connection }, BASE, { target: null } ) ), /CS-BUILD-003/ )
        await assert.rejects( ClickstreamConverter.convertMonth( Object.assign( { connection }, BASE, { rowGroupSize: 10 } ) ), /CS-BUILD-004/ )
        await assert.rejects( ClickstreamConverter.convertMonth( Object.assign( { connection }, BASE, { lang: 'deutsch' } ) ), /CS-TITLE-006/ )
        await assert.rejects( ClickstreamConverter.convertMonth( Object.assign( { connection }, BASE, { month: '2026' } ) ), /CS-TITLE-007/ )
    } )
} )


describe( 'ClickstreamConverter.summarizeYear', () => {
    const YEAR_BASE = {
        sources: [ '/out/de/2026-10.parquet', '/out/de/2026-11.parquet' ],
        target: '/out/de/summary/2026.parquet.part',
        lang: 'de',
        year: '2026',
        months: [ '2026-11', '2026-10' ],
        rowGroupSize: 122880,
        expected: { rows: 5, clicks: 2156 }
    }
    const yearConnection = ( { row = { rows: '5', clicks: '2156', months: '2' } } = {} ) => createFakeConnection( { rules: [ [ /count\( DISTINCT month \)/, [ row ] ] ] } )

    it( 'sums the months per article and records the covered months in the file', async () => {
        const connection = yearConnection()
        const result = await ClickstreamConverter.summarizeYear( Object.assign( { connection }, YEAR_BASE ) )
        assert.deepEqual( result, { lang: 'de', year: '2026', months: [ '2026-10', '2026-11' ], rows: 5, clicks: 2156 } )
        const copy = connection.statements.find( ( statement ) => /^COPY/.test( statement.sql ) )
        assert.match( copy.sql, /GROUP BY curr, month\s+ORDER BY curr, month/ )
        assert.match( copy.sql, /KV_METADATA \{ months: '2026-10,2026-11', lang: 'de', year: '2026' \}/ )
        assert.match( copy.sql, /'\/out\/de\/2026-10\.parquet', '\/out\/de\/2026-11\.parquet'/ )
        assert.match( copy.sql, /::BIGINT AS "wikipediaOther"/ )
    } )

    it( 'fails when the year file does not match the recorded months', async () => {
        const connection = yearConnection( { row: { rows: '4', clicks: '2156', months: '1' } } )
        await assert.rejects( ClickstreamConverter.summarizeYear( Object.assign( { connection }, YEAR_BASE ) ), /CS-BUILD-013: .*rows 5 -> 4, months 2 -> 1/ )
    } )

    it( 'checks its arguments', async () => {
        const connection = yearConnection()
        const run = ( change ) => ClickstreamConverter.summarizeYear( Object.assign( { connection }, YEAR_BASE, change ) )
        await assert.rejects( run( { connection: null } ), /CS-BUILD-001/ )
        await assert.rejects( run( { target: '' } ), /CS-BUILD-003/ )
        await assert.rejects( run( { rowGroupSize: 5 } ), /CS-BUILD-004/ )
        await assert.rejects( run( { year: '26' } ), /CS-BUILD-009/ )
        await assert.rejects( run( { sources: [] } ), /CS-BUILD-010/ )
        await assert.rejects( run( { months: [ '2026-10' ] } ), /CS-BUILD-010/ )
        await assert.rejects( run( { months: [ '2026-10', '2025-12' ] } ), /CS-BUILD-011/ )
        await assert.rejects( run( { months: [ '2026-10', '2026-1' ] } ), /CS-TITLE-007/ )
        await assert.rejects( run( { expected: { rows: 5 } } ), /CS-BUILD-012/ )
        await assert.rejects( run( { expected: null } ), /CS-BUILD-012/ )
        await assert.rejects( run( { lang: 'xx-yy' } ), /CS-TITLE-006/ )
    } )
} )
