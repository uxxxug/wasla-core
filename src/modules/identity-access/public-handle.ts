/**
 * The public handle of an identity — the Wasla ID `WSL-` + 4 + `-` + 4 + `-` + check character.
 *
 * Pure: no I/O, no clock, no randomness of its own. Generation takes the five
 * random bytes as an argument so the caller decides where cryptographic
 * randomness comes from (`node:crypto.randomBytes` in the service) and a test
 * can pin the bytes.
 *
 * The algorithm is a contract shared with WASLA Move Pro (formerly Ceezr), which issues the code in
 * Phase 0 (Move Pro ADR 0322 / this repository's ADR 0021). It is pinned by the
 * vectors in `tests/fixtures/wasla-code.vectors.json`, which are Move Pro's
 * vectors copied as a file:
 *
 *  - alphabet: Crockford Base32 `0123456789ABCDEFGHJKMNPQRSTVWXYZ` (no I L O U);
 *  - payload: 5 bytes = 40 bits = 8 characters, most significant bit first;
 *  - check character: Luhn mod 32 over the payload, in the same alphabet;
 *  - human input: upper-cased, `I`/`L` read as `1`, `O` as `0`, hyphens,
 *    spaces and a leading `WSL` removed — Crockford's reading rule.
 *
 * A handle is not the identity. `identity_id` stays the only key CORE joins
 * on; the handle is what a person can print, dictate and scan.
 */

export const PUBLIC_HANDLE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const PUBLIC_HANDLE_PREFIX = "WSL";
export const PUBLIC_HANDLE_PAYLOAD_LENGTH = 8;
export const PUBLIC_HANDLE_RANDOM_BYTES = 5;
/** The stored shape — the same expression as `identity_public_handle_wasla_code_check`. */
export const PUBLIC_HANDLE_PATTERN = /^WSL-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]$/;
/**
 * How many fresh codes an assignment may try before it gives up. Bounded on
 * purpose: at 2^40 codes a collision is rare, a run of eight is a broken
 * random source or a full table, and both are failures to surface rather than
 * loop on. The same bound Move Pro's `assign_wasla_identity` uses.
 */
export const PUBLIC_HANDLE_MAX_ATTEMPTS = 8;

export type PublicHandleRefusal = "bad_length" | "bad_character" | "bad_check_character";

export interface IdentityPublicHandle {
  identity_id: string;
  wasla_code: string;
  qr_token_version: number;
  qr_rotated_at: string | null;
  created_at: string;
}

const BASE = PUBLIC_HANDLE_ALPHABET.length;

function valueOf(ch: string): number {
  return PUBLIC_HANDLE_ALPHABET.indexOf(ch);
}

/** Luhn mod 32. Throws on a character outside the alphabet: that is a programming error. */
export function publicHandleCheckCharacter(payload: string): string {
  let factor = 2;
  let sum = 0;
  for (let i = payload.length - 1; i >= 0; i -= 1) {
    const codePoint = valueOf(payload[i] as string);
    if (codePoint < 0) throw new Error("publicHandleCheckCharacter: character outside alphabet");
    let addend = factor * codePoint;
    factor = factor === 2 ? 1 : 2;
    addend = Math.floor(addend / BASE) + (addend % BASE);
    sum += addend;
  }
  return PUBLIC_HANDLE_ALPHABET[(BASE - (sum % BASE)) % BASE] as string;
}

/** Five bytes to the canonical code. */
export function publicHandleFromBytes(bytes: Uint8Array): string {
  if (bytes.length !== PUBLIC_HANDLE_RANDOM_BYTES) {
    throw new Error(`publicHandleFromBytes: expected ${PUBLIC_HANDLE_RANDOM_BYTES} bytes`);
  }
  let value = 0n;
  for (const b of bytes) value = (value << 8n) | BigInt(b);
  let payload = "";
  for (let i = PUBLIC_HANDLE_PAYLOAD_LENGTH - 1; i >= 0; i -= 1) {
    payload += PUBLIC_HANDLE_ALPHABET[Number((value >> BigInt(i * 5)) & 31n)];
  }
  return `${PUBLIC_HANDLE_PREFIX}-${payload.slice(0, 4)}-${payload.slice(4, 8)}-${publicHandleCheckCharacter(payload)}`;
}

/** Human input to the nine candidate characters (payload + check), or a wrong length. */
export function normalisePublicHandleInput(input: string): string {
  let s = input.toUpperCase().replace(/[\s-]/g, "");
  if (s.startsWith(PUBLIC_HANDLE_PREFIX)) s = s.slice(PUBLIC_HANDLE_PREFIX.length);
  return s.replace(/[IL]/g, "1").replace(/O/g, "0");
}

export type ParsedPublicHandle =
  | { ok: true; wasla_code: string }
  | { ok: false; reason: PublicHandleRefusal };

export function parsePublicHandle(input: string): ParsedPublicHandle {
  const s = normalisePublicHandleInput(input);
  if (s.length !== PUBLIC_HANDLE_PAYLOAD_LENGTH + 1) return { ok: false, reason: "bad_length" };
  for (const ch of s) if (valueOf(ch) < 0) return { ok: false, reason: "bad_character" };
  const payload = s.slice(0, PUBLIC_HANDLE_PAYLOAD_LENGTH);
  if (publicHandleCheckCharacter(payload) !== s[PUBLIC_HANDLE_PAYLOAD_LENGTH]) {
    return { ok: false, reason: "bad_check_character" };
  }
  return {
    ok: true,
    wasla_code: `${PUBLIC_HANDLE_PREFIX}-${payload.slice(0, 4)}-${payload.slice(4, 8)}-${s[PUBLIC_HANDLE_PAYLOAD_LENGTH]}`,
  };
}

/** A stored code: canonical shape and a correct check character. */
export function isCanonicalPublicHandle(code: string): boolean {
  if (!PUBLIC_HANDLE_PATTERN.test(code)) return false;
  const parsed = parsePublicHandle(code);
  return parsed.ok && parsed.wasla_code === code;
}
