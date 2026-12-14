import { describe, it } from 'node:test'
import { strict as assert } from 'node:assert'
import { ArticleTitle } from '../../src/clickstream/ArticleTitle.mjs'


describe( 'ArticleTitle.parse', () => {
    it( 'turns spaces into underscores and capitalises the first letter', () => {
        const { title, urlLanguage } = ArticleTitle.parse( { input: '  berliner   Mauer ' } )
        assert.equal( title, 'Berliner_Mauer' )
        assert.equal( urlLanguage, null )
    } )

    it( 'keeps an existing underscore form and collapses doubles', () => {
        assert.equal( ArticleTitle.parse( { input: 'Berliner__Mauer_' } ).title, 'Berliner_Mauer' )
    } )

    it( 'keeps a first letter whose upper case is longer (German sharp s)', () => {
        assert.equal( ArticleTitle.parse( { input: 'ßtest' } ).title, 'ßtest' )
    } )

    it( 'capitalises a first letter outside ASCII', () => {
        assert.equal( ArticleTitle.parse( { input: 'österreich' } ).title, 'Österreich' )
    } )

    it( 'reads a desktop article URL with percent encoding and fragment', () => {
        const { title, urlLanguage } = ArticleTitle.parse( { input: 'https://de.wikipedia.org/wiki/K%C3%B6ln#Geschichte' } )
        assert.equal( title, 'Köln' )
        assert.equal( urlLanguage, 'de' )
    } )

    it( 'reads a mobile URL', () => {
        const { title, urlLanguage } = ArticleTitle.parse( { input: 'https://en.m.wikipedia.org/wiki/Berlin_Wall' } )
        assert.equal( title, 'Berlin_Wall' )
        assert.equal( urlLanguage, 'en' )
    } )

    it( 'reads an index.php URL with a title parameter', () => {
        const { title } = ArticleTitle.parse( { input: 'https://de.wikipedia.org/w/index.php?title=Berliner_Mauer&action=history' } )
        assert.equal( title, 'Berliner_Mauer' )
    } )

    it( 'rejects a URL of another site', () => {
        assert.throws( () => ArticleTitle.parse( { input: 'https://example.com/wiki/Berlin' } ), /CS-TITLE-008/ )
    } )

    it( 'rejects a Wikipedia URL without a title', () => {
        assert.throws( () => ArticleTitle.parse( { input: 'https://de.wikipedia.org/' } ), /CS-TITLE-008/ )
        assert.throws( () => ArticleTitle.parse( { input: 'https://de.wikipedia.org/w/index.php?title=' } ), /CS-TITLE-008/ )
    } )

    it( 'rejects a URL that cannot be parsed', () => {
        assert.throws( () => ArticleTitle.parse( { input: 'https://' } ), /CS-TITLE-008/ )
    } )

    it( 'rejects a broken percent encoding', () => {
        assert.throws( () => ArticleTitle.parse( { input: 'https://de.wikipedia.org/wiki/%E0%A4%A' } ), /CS-TITLE-009/ )
    } )

    it( 'rejects empty, non-string and too long input', () => {
        assert.throws( () => ArticleTitle.parse( { input: '   ' } ), /CS-TITLE-001/ )
        assert.throws( () => ArticleTitle.parse( { input: 42 } ), /CS-TITLE-001/ )
        assert.throws( () => ArticleTitle.parse( { input: 'a'.repeat( 2049 ) } ), /CS-TITLE-002/ )
    } )

    it( 'rejects input that is only underscores', () => {
        assert.throws( () => ArticleTitle.parse( { input: '___' } ), /CS-TITLE-003/ )
    } )

    it( 'rejects characters Wikipedia does not allow', () => {
        assert.throws( () => ArticleTitle.parse( { input: 'A|B' } ), /CS-TITLE-004/ )
        assert.throws( () => ArticleTitle.parse( { input: 'A{B}' } ), /CS-TITLE-004/ )
    } )

    it( 'rejects a title over 255 bytes', () => {
        assert.throws( () => ArticleTitle.parse( { input: 'ä'.repeat( 130 ) } ), /CS-TITLE-005/ )
    } )
} )


describe( 'ArticleTitle.language and month', () => {
    it( 'accepts plain language codes', () => {
        assert.equal( ArticleTitle.language( { lang: 'de' } ).lang, 'de' )
        assert.equal( ArticleTitle.language( { lang: 'fil' } ).lang, 'fil' )
    } )

    it( 'rejects anything that could leave the folder', () => {
        assert.throws( () => ArticleTitle.language( { lang: '../de' } ), /CS-TITLE-006/ )
        assert.throws( () => ArticleTitle.language( { lang: 'DE' } ), /CS-TITLE-006/ )
        assert.throws( () => ArticleTitle.language( { lang: undefined } ), /CS-TITLE-006/ )
    } )

    it( 'accepts YYYY-MM and rejects other forms', () => {
        assert.equal( ArticleTitle.month( { month: '2026-11' } ).month, '2026-11' )
        assert.throws( () => ArticleTitle.month( { month: '2026-13' } ), /CS-TITLE-007/ )
        assert.throws( () => ArticleTitle.month( { month: '2026-1' } ), /CS-TITLE-007/ )
        assert.throws( () => ArticleTitle.month( { month: null } ), /CS-TITLE-007/ )
    } )
} )
