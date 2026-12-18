/**
 * What the migration gate reads of a forward migration: its code with the
 * comments removed and every string kept.
 *
 * The gate used to drop comments with `sql.replace(/--[^\n]*\/g, "")`. That
 * regex does not know where a string literal is, so a `--` *inside* a string
 * started a "comment" that swallowed the rest of the line:
 *
 *     EXECUTE 'x--'; TRUNCATE audit_entry;
 *
 * became `EXECUTE 'x` and the TRUNCATE was never scanned (reviewer finding on
 * core#147). This lexer walks the text once and knows the five places where
 * `--` and `/*` are not comment openers in PostgreSQL:
 *
 *   - standard strings  '…'   ('' is an escaped quote)
 *   - escape strings    E'…'  (\' and \\ are escapes as well)
 *   - quoted identifiers "…"  ("" is an escaped quote)
 *   - dollar quotes      $tag$…$tag$ (tag may be empty)
 *   - block comments     /* … *\/, which nest in PostgreSQL
 *
 * Strings are KEPT in the output on purpose: a destructive statement inside an
 * `EXECUTE '…'` string is still a destructive statement, and the gate has always
 * refused it. Only comments are removed (each replaced by one space, so that
 * `DROP/**\/TABLE` cannot glue two words into one or split one into two).
 *
 * An unterminated string or comment is not guessed at: the rest of the file is
 * kept as code, so the gate errs towards refusing.
 */

const DOLLAR_TAG = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/;

/** @param {string} sql */
export function stripSqlComments(sql) {
  let out = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    const next = sql[i + 1];

    // line comment
    if (c === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      out += " ";
      if (end === -1) break;
      i = end; // keep the newline itself
      continue;
    }

    // block comment (nesting)
    if (c === "/" && next === "*") {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (sql[j] === "/" && sql[j + 1] === "*") { depth++; j += 2; continue; }
        if (sql[j] === "*" && sql[j + 1] === "/") { depth--; j += 2; continue; }
        j++;
      }
      if (depth > 0) { out += sql.slice(i); break; } // unterminated: keep as code
      out += " ";
      i = j;
      continue;
    }

    // escape string E'…' (the E must not be the tail of an identifier)
    if ((c === "E" || c === "e") && next === "'" && !/[A-Za-z0-9_$]/.test(sql[i - 1] ?? "")) {
      let j = i + 2;
      while (j < n) {
        if (sql[j] === "\\") { j += 2; continue; }
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") { j += 2; continue; }
          break;
        }
        j++;
      }
      out += sql.slice(i, Math.min(j + 1, n));
      i = j + 1;
      continue;
    }

    // standard string / quoted identifier
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < n) {
        if (sql[j] === c) {
          if (sql[j + 1] === c) { j += 2; continue; }
          break;
        }
        j++;
      }
      out += sql.slice(i, Math.min(j + 1, n));
      i = j + 1;
      continue;
    }

    // dollar quote $tag$…$tag$ (not a positional parameter like $1)
    if (c === "$" && !/[A-Za-z0-9_]/.test(sql[i - 1] ?? "")) {
      const m = DOLLAR_TAG.exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        const close = sql.indexOf(tag, i + tag.length);
        const end = close === -1 ? n : close + tag.length;
        out += sql.slice(i, end);
        i = end;
        continue;
      }
    }

    out += c;
    i++;
  }
  return out;
}

/**
 * Statements a forward migration may not contain. `TRUNCATE ON <table>` is the
 * event clause of a trigger that refuses TRUNCATE (0033), not a TRUNCATE.
 *
 * `DISABLE TRIGGER` (and its blanket form `session_replication_role`, which
 * stops ordinary triggers firing for the session) would switch off the
 * append-only and no-TRUNCATE guards themselves, so a migration that does it is
 * refused like the statements those guards exist to stop.
 */
export const DESTRUCTIVE_PATTERNS = Object.freeze([
  /\bDROP\s+TABLE\b/i,
  /\bTRUNCATE\b(?!\s+ON\b)/i,
  /\bDROP\s+COLUMN\b/i,
  /\bDELETE\s+FROM\b/i,
  /\bDISABLE\s+TRIGGER\b/i,
  /\bsession_replication_role\b/i,
]);

/**
 * @param {string} sql the full text of one forward migration
 * @returns {RegExp[]} the patterns it matches, after comments are removed
 */
export function destructiveStatements(sql) {
  const code = stripSqlComments(sql);
  return DESTRUCTIVE_PATTERNS.filter((pattern) => pattern.test(code));
}
