-- WASLA CORE — migration 0022: the public handle of an identity (Wasla ID)
-- Forward only, additive. No table here is owned by MOVE or MARKET.
-- Rollback: db/migrations/0022_identity_public_handle.down.sql
-- Decision: docs/adr/0021-identity-public-handle.md
--
-- What this is.
--
-- A Wasla ID is the stable, human-readable reference to a person that can be
-- printed on a card and carried in a signed QR token: the prefix `WSL-`, then
-- eight Crockford Base32 characters in two groups of four, drawn from five
-- cryptographically random bytes, then one Luhn mod 32 check character. It is a *handle* on an identity, not the
-- identity: `identity_id` stays the only key CORE joins on, and a handle that
-- leaked tells its finder nothing CORE uses internally.
--
-- What this migration deliberately does not do (Phase 0 of the trust network).
--
--  * It issues nothing. In Phase 0 the product (ceezr / MOVE) issues the code in
--    its own `wasla_identities` table and keeps it; this table is the shape CORE
--    will own once identities are linked, so that the link moves a value into a
--    column that already has its rules rather than designing the column under
--    the pressure of a migration with live traffic behind it.
--  * There is no HTTP route, no event, and no synchronous path (ADR 0008's
--    closed list is unchanged), and no producer writes here yet.
--  * The check character is not restated in SQL. The `CHECK` below is the shape
--    of the value; the check character is verified by the domain
--    (`src/modules/identity-access/public-handle.ts`) before any write, and the
--    shared vectors in `tests/fixtures/wasla-code.vectors.json` pin both.
--
-- Why the code is not the primary key: a handle can be reissued under a new
-- policy (a longer code, a different prefix) without the identity changing.
-- One handle per identity, and one identity per handle — both directions
-- unique — because a code naming two people is the defect a trust network
-- exists to prevent.
--
-- `qr_token_version` starts at 1 and only grows: rotating it invalidates every
-- QR token printed or photographed under an earlier version without changing
-- the code a person already gave to others.

BEGIN;

CREATE TABLE identity_public_handle (
  identity_id uuid PRIMARY KEY REFERENCES identity(identity_id),
  wasla_code text NOT NULL UNIQUE
    CHECK (wasla_code ~ '^WSL-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]$'),
  qr_token_version integer NOT NULL DEFAULT 1 CHECK (qr_token_version >= 1),
  qr_rotated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE identity_public_handle IS
  'The public, printable handle of a CORE identity (Wasla ID: WSL, two groups of four, one check character). Not the identity: identity_id stays the only join key. Phase 0: shape only, no producer, no route, no event (docs/adr/0021-identity-public-handle.md).';
COMMENT ON COLUMN identity_public_handle.wasla_code IS
  'Crockford Base32 payload of five random bytes plus a Luhn mod 32 check character. The CHECK constrains the shape; the check character is verified by the domain before a write.';
COMMENT ON COLUMN identity_public_handle.qr_token_version IS
  'Version bound into every signed QR token. Rotating it invalidates every earlier token without changing the code.';

-- Migration 0006 enabled deny-by-default RLS from a hardcoded list, so a new
-- table does not inherit it (the same reason 0008, 0010, 0012, 0013 and 0018
-- enable it explicitly).
ALTER TABLE identity_public_handle ENABLE ROW LEVEL SECURITY;

INSERT INTO schema_migrations (version) VALUES ('0022_identity_public_handle')
ON CONFLICT (version) DO NOTHING;

COMMIT;
