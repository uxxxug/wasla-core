/** Types for `migration-sql.mjs` (plain ESM: the gate runs under bare node). */
export declare function stripSqlComments(sql: string): string;
export declare const DESTRUCTIVE_PATTERNS: readonly RegExp[];
export declare function destructiveStatements(sql: string): RegExp[];
