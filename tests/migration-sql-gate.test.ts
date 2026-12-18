/**
 * The migration gate's lexer (`scripts/lib/migration-sql.mjs`).
 *
 * The gate once removed comments with a regex that did not know where a string
 * was, so `EXECUTE 'x--'; TRUNCATE t;` lost its TRUNCATE to a "comment" that
 * started inside the string (reviewer finding on core#147). Each case below is a
 * mutation the gate must refuse, or a legitimate text it must accept, and the
 * first block pins that exact bypass.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DESTRUCTIVE_PATTERNS,
  destructiveStatements,
  stripSqlComments,
} from "../scripts/lib/migration-sql.mjs";

const refused = (sql: string): boolean => destructiveStatements(sql).length > 0;

describe("a `--` inside a quoted text does not hide the rest of the line", () => {
  it.each([
    ["standard string", "EXECUTE 'x--'; TRUNCATE t;"],
    ["escape string", "EXECUTE E'x\\'--'; TRUNCATE t;"],
    ["doubled quote", "EXECUTE 'it''s --'; TRUNCATE t;"],
    ["quoted identifier", 'SELECT 1 AS "a--b"; TRUNCATE t;'],
    ["dollar quote", "DO $$ BEGIN PERFORM '--'; END $$; TRUNCATE t;"],
    ["tagged dollar quote", "DO $fn$ SELECT '--' $fn$; TRUNCATE t;"],
    ["`/*` inside a string", "EXECUTE '/*'; TRUNCATE t; -- */"],
  ])("%s", (_name, sql) => {
    expect(refused(sql)).toBe(true);
  });
});

describe("statements inside strings are still scanned", () => {
  it.each([
    "EXECUTE 'TRUNCATE audit_entry';",
    "DO $$ BEGIN EXECUTE 'DROP TABLE x'; END $$;",
    "EXECUTE format('DELETE FROM %I', t);",
  ])("%s", (sql) => {
    expect(refused(sql)).toBe(true);
  });
});

describe("comments are not scanned", () => {
  it.each([
    "-- TRUNCATE is refused by 0033\nSELECT 1;",
    "/* DROP TABLE x */ SELECT 1;",
    "/* outer /* nested DROP TABLE */ still comment */ SELECT 1;",
    "CREATE TRIGGER t_no_truncate BEFORE TRUNCATE ON t FOR EACH STATEMENT EXECUTE FUNCTION refuse_truncate();",
  ])("%s", (sql) => {
    expect(refused(sql)).toBe(false);
  });

  it("a block comment between two words does not glue or split them", () => {
    expect(refused("DROP/**/TABLE x;")).toBe(true);
    expect(stripSqlComments("a/**/b")).toBe("a b");
  });
});

describe("switching the guards off is refused (DISABLE TRIGGER)", () => {
  it.each([
    "ALTER TABLE audit_entry DISABLE TRIGGER audit_entry_no_truncate;",
    "ALTER TABLE audit_entry DISABLE TRIGGER ALL;",
    "alter table ledger_entry disable   trigger user;",
    "SET session_replication_role = replica;",
    "EXECUTE 'ALTER TABLE x DISABLE TRIGGER ALL';",
  ])("%s", (sql) => {
    expect(refused(sql)).toBe(true);
  });

  it("ENABLE TRIGGER is not refused", () => {
    expect(refused("ALTER TABLE t ENABLE TRIGGER t_no_truncate;")).toBe(false);
  });
});

describe("the original four destructive forms are still refused", () => {
  it.each([
    "DROP TABLE x;",
    "TRUNCATE x;",
    "TRUNCATE ONLY x;",
    "ALTER TABLE x DROP COLUMN y;",
    "DELETE FROM x;",
  ])("%s", (sql) => {
    expect(refused(sql)).toBe(true);
  });

  it("declares six patterns", () => {
    expect(DESTRUCTIVE_PATTERNS).toHaveLength(6);
  });
});

describe("an unterminated quote or comment errs towards refusing", () => {
  it.each(["EXECUTE 'x; TRUNCATE t;", "/* TRUNCATE t;", "DO $$ TRUNCATE t;"])(
    "%s",
    (sql) => {
      expect(refused(sql)).toBe(true);
    },
  );
});

describe("every forward migration in db/migrations passes the new lexer", () => {
  const dir = join(process.cwd(), "db", "migrations");
  const forward = readdirSync(dir).filter((f) => f.endsWith(".sql") && !f.endsWith(".down.sql"));
  it.each(forward)("%s", (file) => {
    const found = destructiveStatements(readFileSync(join(dir, file), "utf8"));
    expect(found.map(String)).toEqual([]);
  });
});
