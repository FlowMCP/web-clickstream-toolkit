//
// ArticleTitle
// ------------
// Turns user input into the form the clickstream uses for an article: the page
// title with underscores instead of spaces and an upper-case first letter
// (Wikipedia capitalises the first letter of every title). Input may be a title
// ("Berliner Mauer") or a Wikipedia URL (".../wiki/Berliner_Mauer", mobile
// host, or "index.php?title=..."); a URL also tells the language of its host.
//
// Language codes and months are checked here too, because they become parts of
// file names: only plain codes ("de", "en") and YYYY-MM months are accepted.
//

const MAX_TITLE_BYTES = 255
const MAX_INPUT_LENGTH = 2048
const FORBIDDEN = /[#<>[\]|{}\u0000-\u001f\u007f]/
const LANGUAGE = /^[a-z]{2,3}$/
const MONTH = /^[0-9]{4}-(0[1-9]|1[0-2])$/
const WIKI_HOST = /^([a-z]{2,3})(\.m)?\.wikipedia\.org$/


export class ArticleTitle {
    static parse( { input } ) {
        if( typeof input !== 'string' || input.trim().length === 0 ) {
            throw new Error( 'CS-TITLE-001: title must be a non-empty string' )
        }
        if( input.length > MAX_INPUT_LENGTH ) {
            throw new Error( `CS-TITLE-002: input longer than ${MAX_INPUT_LENGTH} characters` )
        }

        const { raw, urlLanguage } = ArticleTitle.#fromInput( { input: input.trim() } )
        const spaced = raw
            .replaceAll( '_', ' ' )
            .replace( /\s+/g, ' ' )
            .trim()
        if( spaced.length === 0 ) {
            throw new Error( 'CS-TITLE-003: input holds no article title' )
        }
        if( FORBIDDEN.test( spaced ) ) {
            throw new Error( 'CS-TITLE-004: title contains a character Wikipedia does not allow (# < > [ ] | { } or a control character)' )
        }
        const { first } = ArticleTitle.#upperFirst( { text: spaced } )
        const title = first.replaceAll( ' ', '_' )
        if( new TextEncoder().encode( title ).length > MAX_TITLE_BYTES ) {
            throw new Error( `CS-TITLE-005: title longer than ${MAX_TITLE_BYTES} bytes` )
        }

        return { title, urlLanguage }
    }


    static language( { lang } ) {
        if( typeof lang !== 'string' || !LANGUAGE.test( lang ) ) {
            throw new Error( 'CS-TITLE-006: lang must be a Wikipedia language code such as de or en' )
        }

        return { lang }
    }


    static month( { month } ) {
        if( typeof month !== 'string' || !MONTH.test( month ) ) {
            throw new Error( 'CS-TITLE-007: month must be YYYY-MM, e.g. 2026-11' )
        }

        return { month }
    }


    static #fromInput( { input } ) {
        if( !/^https?:\/\//i.test( input ) ) {
            return { raw: input, urlLanguage: null }
        }

        const url = ArticleTitle.#readUrl( { input } )
        const hostMatch = WIKI_HOST.exec( url.hostname.toLowerCase() )
        if( hostMatch === null ) {
            throw new Error( 'CS-TITLE-008: URL is not a Wikipedia article address (<lang>.wikipedia.org)' )
        }
        const fromPath = url.pathname.startsWith( '/wiki/' ) ? url.pathname.slice( '/wiki/'.length ) : null
        const fromQuery = url.searchParams.get( 'title' )
        const encoded = fromPath !== null && fromPath.length > 0 ? fromPath : null
        if( encoded === null && ( fromQuery === null || fromQuery.length === 0 ) ) {
            throw new Error( 'CS-TITLE-008: URL is not a Wikipedia article address (<lang>.wikipedia.org)' )
        }
        const raw = encoded !== null ? ArticleTitle.#decode( { text: encoded } ) : fromQuery

        return { raw, urlLanguage: hostMatch[ 1 ] }
    }


    static #readUrl( { input } ) {
        try {
            return new URL( input )
        } catch( error ) {
            throw new Error( 'CS-TITLE-008: URL is not a Wikipedia article address (<lang>.wikipedia.org)' )
        }
    }


    static #decode( { text } ) {
        try {
            return decodeURIComponent( text )
        } catch( error ) {
            throw new Error( 'CS-TITLE-009: URL holds a broken percent encoding' )
        }
    }


    // Wikipedia capitalises the first letter; a letter whose upper case has a
    // different length (German ß -> SS) stays as it is, as MediaWiki keeps it.
    static #upperFirst( { text } ) {
        const [ head ] = text
        const upper = head.toUpperCase()
        const first = upper.length === head.length ? upper + text.slice( head.length ) : text

        return { first }
    }
}
