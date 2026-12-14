// A stand-in for a DuckDB connection: records every SQL statement and answers
// reads from a list of [ pattern, rows ] rules (first matching pattern wins).

const createFakeConnection = ( { rules = [], failOn = null } = {} ) => {
    const statements = []
    const answer = ( { sql } ) => {
        const rule = rules.find( ( [ pattern ] ) => pattern.test( sql ) )
        const rows = rule === undefined ? [] : ( typeof rule[ 1 ] === 'function' ? rule[ 1 ]( { sql } ) : rule[ 1 ] )

        return { getRowObjectsJson: () => rows }
    }
    const guard = ( { sql } ) => {
        if( failOn !== null && failOn.test( sql ) ) {
            throw new Error( `fake failure for: ${sql.slice( 0, 40 )}` )
        }
    }
    const connection = {
        statements,
        run: async ( sql ) => {
            statements.push( { sql, values: undefined } )
            guard( { sql } )
        },
        runAndReadAll: async ( sql, values ) => {
            statements.push( { sql, values } )
            guard( { sql } )

            return answer( { sql } )
        }
    }

    return connection
}



export { createFakeConnection }
