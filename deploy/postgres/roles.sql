-- Least-privilege operational roles for one WASLA service database
-- (docs/backup-dr.md §3 "separated privileges"). Run once per cluster by the
-- database administrator, never by the application:
--
--   psql "$ADMIN_URL/<db>" -v backup_password="$(openssl rand -hex 24)" -f deploy/postgres/roles.sql
--
-- The password is a psql variable read from the operator's environment or
-- secret store at run time; it is never written to this file or to git.
--
-- wasla_backup: may read everything (pg_read_all_data, BYPASSRLS so RLS
--   deny-by-default does not silently produce an empty dump) and nothing else.
--   It cannot write, create, alter, drop, own objects or create roles. It holds
--   no decryption key: backups are encrypted to the owner's age public key.
-- Restores are done by a DIFFERENT principal (the recovery site's admin) into a
-- NEW database; the backup role can never restore over live data.
\set ON_ERROR_STOP on
SELECT format('CREATE ROLE wasla_backup LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS PASSWORD %L', :'backup_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wasla_backup') \gexec
ALTER ROLE wasla_backup NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS;
ALTER ROLE wasla_backup SET default_transaction_read_only = on;
GRANT pg_read_all_data TO wasla_backup;
REVOKE CREATE ON SCHEMA public FROM wasla_backup;
SELECT format('GRANT CONNECT ON DATABASE %I TO wasla_backup', current_database()) \gexec
