-- WASLA CORE — migration 0032 down: drop the finance documents and the
-- provider-event inbox. Drops exactly what 0032 added; the books (0030) stay.
-- Irreversible for any recorded document: run only on a database whose
-- documents are empty or disposable (CI, a fresh environment).

BEGIN;

DROP TABLE IF EXISTS finance_provider_event;
DROP TABLE IF EXISTS finance_document;

DROP FUNCTION IF EXISTS finance_provider_event_agrees();
DROP FUNCTION IF EXISTS finance_document_agrees();

DELETE FROM schema_migrations WHERE version = '0032_finance_documents';

COMMIT;
