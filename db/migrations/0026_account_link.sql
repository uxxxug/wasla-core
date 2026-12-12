-- WASLA CORE — migration 0026: per-product account links (ADR 0027)
-- Forward only, additive. One new table; nothing existing changes.
-- Rollback: db/migrations/0026_account_link.down.sql
--
-- What this is.
--
-- Owner decision 2026-12-12: MOVE PRO, MARKET and TRUST each remain the source
-- of truth for their own accounts, sessions and permissions. CORE is not a
-- unified identity provider that replaces them; it is the layer that links
-- them. A CORE `identity` is the cross-product link subject, and an
-- `account_link` row says "account <account_id> in product <system> is that
-- subject".
--
-- A link is only ever made on a verified channel identifier the product itself
-- verified (a Telegram user id from signed initData, an OTP-verified phone or
-- e-mail), never on similar names, numbers or other data. Two rules keep a link
-- from silently merging people:
--
--   account_link_account_active_key   one active link per (system, account_id)
--   account_link_identity_active_key  one active link per (identity_id, system):
--                                     a second account of the same person in the
--                                     same product is refused, not merged.
--
-- Unlinking keeps the row (status 'unlinked', unlinked_at set) so the history of
-- who was linked to whom stays auditable; only the active rows are unique.

BEGIN;

CREATE TABLE account_link (
  account_link_id   uuid PRIMARY KEY,
  identity_id       uuid NOT NULL REFERENCES identity (identity_id),
  system            text NOT NULL,
  account_id        text NOT NULL,
  basis_channel_type text NOT NULL,
  basis_external_id text NOT NULL,
  basis_verified_at timestamptz NOT NULL,
  status            text NOT NULL,
  linked_at         timestamptz NOT NULL,
  unlinked_at       timestamptz,
  CONSTRAINT account_link_system_check
    CHECK (system IN ('wasla-market', 'wasla-move', 'wasla-trust')),
  CONSTRAINT account_link_account_id_check CHECK (btrim(account_id) <> ''),
  CONSTRAINT account_link_basis_channel_check
    CHECK (basis_channel_type IN ('telegram', 'phone', 'email')),
  CONSTRAINT account_link_basis_external_id_check CHECK (btrim(basis_external_id) <> ''),
  CONSTRAINT account_link_status_check CHECK (status IN ('active', 'unlinked')),
  CONSTRAINT account_link_unlinked_presence
    CHECK ((status = 'unlinked') = (unlinked_at IS NOT NULL))
);

CREATE UNIQUE INDEX account_link_account_active_key
  ON account_link (system, account_id)
  WHERE status = 'active';

CREATE UNIQUE INDEX account_link_identity_active_key
  ON account_link (identity_id, system)
  WHERE status = 'active';

CREATE INDEX account_link_identity_idx ON account_link (identity_id);

-- A link moves once, active -> unlinked, and nothing else about it changes.
CREATE FUNCTION account_link_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'unlinked' THEN
    RAISE EXCEPTION 'account_link %: an unlinked link is final', OLD.account_link_id;
  END IF;
  IF NEW.status <> 'unlinked'
     OR NEW.identity_id IS DISTINCT FROM OLD.identity_id
     OR NEW.system IS DISTINCT FROM OLD.system
     OR NEW.account_id IS DISTINCT FROM OLD.account_id
     OR NEW.basis_channel_type IS DISTINCT FROM OLD.basis_channel_type
     OR NEW.basis_external_id IS DISTINCT FROM OLD.basis_external_id
     OR NEW.basis_verified_at IS DISTINCT FROM OLD.basis_verified_at
     OR NEW.linked_at IS DISTINCT FROM OLD.linked_at THEN
    RAISE EXCEPTION 'account_link %: only active -> unlinked is allowed', OLD.account_link_id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER account_link_transition
BEFORE UPDATE ON account_link
FOR EACH ROW EXECUTE FUNCTION account_link_transition();

CREATE FUNCTION account_link_no_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'account_link %: links are never deleted; unlink instead', OLD.account_link_id;
END;
$$;

CREATE TRIGGER account_link_no_delete
BEFORE DELETE ON account_link
FOR EACH ROW EXECUTE FUNCTION account_link_no_delete();

-- Deny by default, like every CORE table: CORE's own role is the only reader.
ALTER TABLE account_link ENABLE ROW LEVEL SECURITY;

INSERT INTO schema_migrations (version) VALUES ('0026_account_link')
ON CONFLICT (version) DO NOTHING;

COMMIT;
