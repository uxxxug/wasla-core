# ADR 0021 — Identity public handle (Wasla ID)

- **Status:** accepted for Phase 0 (schema and domain only)
- **Date:** 2026-11-29
- **Touches:** ADR 0003 (CORE is the source of truth for identity), ADR 0008
  (closed list of synchronous paths), ADR 0011 (database ownership), ADR 0014
  (party profile folded onto identity)

## Context

The Wasla trust network needs one stable, human-readable reference to a person
that can be read aloud, printed on a card and carried in a signed QR token,
across every surface (rider bot, driver bot, mini app) and, later, across
products. `identity_id` is a UUID: it is the right join key and the wrong thing
to print. Printing it would also make the internal key public.

In Phase 0 the product (WASLA Move Pro, formerly Ceezr) issues the code itself, in its own
`wasla_identities` table, because no product identity is linked to a CORE
identity yet (Move Pro ADR 0322). CORE must nevertheless own the shape the code
will have once that link exists, so the link moves a value into a column whose
rules are already proved rather than designing the column under the pressure of
a migration with live traffic behind it.

## Decision

1. **A handle, not an identifier.** `identity_public_handle` (migration 0022)
   holds at most one `wasla_code` per identity and at most one identity per
   `wasla_code` (`identity_public_handle_pkey`,
   `identity_public_handle_wasla_code_key`). `identity_id` stays the only key
   CORE joins on; `docs/identifiers.md` lists `wasla_code` as a deliberate
   non-UUID column.
2. **Format.** `WSL-XXXX-XXXX-C`: eight Crockford Base32 characters
   (`0123456789ABCDEFGHJKMNPQRSTVWXYZ`) encoding five cryptographically random
   bytes, plus one Luhn mod 32 check character over the eight. Input is
   normalised before parsing — upper case, `I`/`L` read as `1`, `O` as `0`,
   hyphens, spaces and the `WSL` prefix stripped — and refused with exactly one
   of `bad_length`, `bad_character`, `bad_check_character`.
3. **Where each rule lives.** The schema `CHECK`
   (`identity_public_handle_wasla_code_check`) constrains the stored shape; the
   reference backend restates the same rule in `row-rules.ts`. The check
   character is verified by the domain (`public-handle.ts`). The vectors in
   `tests/fixtures/wasla-code.vectors.json` are Move Pro's
   `packages/domain/identity/wasla-code.vectors.json` with only `$comment`
   changed, so both repositories are
   held to the same alphabet, encoding and check character.
4. **Issuance.** `IdentityService.assignPublicHandle` draws from
   `crypto.randomBytes`, is idempotent per identity, and retries a collision on
   `identity_public_handle_wasla_code_key` at most
   `PUBLIC_HANDLE_MAX_ATTEMPTS = 8` times before refusing with a `conflict`. A
   concurrent winner on the primary key is returned, not overwritten.
5. **QR rotation.** `qr_token_version` starts at 1 and only grows
   (`identity_public_handle_qr_token_version_check`); rotating it invalidates
   every earlier signed token without changing the code a person already gave
   to others. Signing secrets are not CORE's in Phase 0.

## What this ADR does not do

- No HTTP route, no event, no synchronous path: ADR 0008's closed list is
  unchanged, and no contract file changes.
- No producer writes the table in Phase 0, and no data is migrated into it.
- No profile fields. ADR 0014 folds the party profile onto `identity`; this
  table carries a handle and a token version, nothing a profile would hold.
- Nothing here is owned by MOVE or MARKET (ADR 0002, ADR 0011).

## Consequences

- Linking Move Pro's `users.id` to a CORE `identity_id` (a later phase) copies
  `wasla_identities.wasla_code` into this table unchanged; the code a person
  already holds stays valid.
- The rollback (`0022_identity_public_handle.down.sql`) refuses to run while any
  handle exists, because dropping the table would invalidate printed codes.
