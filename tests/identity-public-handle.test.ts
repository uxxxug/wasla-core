/**
 * The public handle of an identity (Wasla ID, ADR 0021, migration 0022).
 *
 * Three things are held here, in this order:
 *
 *   1. The encoding is the one WASLA Move Pro (formerly Ceezr) ships. The vectors are Move Pro's file, copied
 *      (ADR 0001: no shared runtime package), and every case in them is run
 *      against `public-handle.ts`. A drift in alphabet, bit order or check
 *      character fails here before any code reaches a card.
 *   2. Issuance is bounded. A collision on the unique code is retried, at most
 *      `PUBLIC_HANDLE_MAX_ATTEMPTS` times, and then refused — measured with a
 *      random source the test controls, on both backends.
 *   3. The schema agrees with the domain about the stored shape: every code the
 *      domain produces passes the `CHECK`, and the shapes the domain refuses to
 *      store are refused by the database as well.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCoreApp, type CoreApp } from "../src/app.js";
import { FixedClock } from "../src/platform/clock.js";
import {
  memoryPersistence,
  postgresPersistence,
  type Persistence,
} from "../src/platform/persistence/backends.js";
import { NO_SCOPE } from "../src/platform/persistence/transaction.js";
import {
  isCanonicalPublicHandle,
  normalisePublicHandleInput,
  parsePublicHandle,
  PUBLIC_HANDLE_ALPHABET,
  PUBLIC_HANDLE_MAX_ATTEMPTS,
  PUBLIC_HANDLE_PATTERN,
  PUBLIC_HANDLE_RANDOM_BYTES,
  publicHandleCheckCharacter,
  publicHandleFromBytes,
} from "../src/modules/identity-access/public-handle.js";
import { identity } from "./support/rows.js";

interface Vectors {
  alphabet: string;
  check_char: { payload: string; check: string }[];
  encode: { bytes_hex: string; code: string }[];
  parse_ok: { input: string; canonical: string }[];
  parse_reject: { input: string; reason: string }[];
}

const here = dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(
  readFileSync(join(here, "fixtures", "wasla-code.vectors.json"), "utf8"),
) as Vectors;

const hex = (value: string) => Uint8Array.from(Buffer.from(value, "hex"));

describe("Wasla ID encoding matches the shared vectors", () => {
  it("uses the same Crockford Base32 alphabet", () => {
    expect(PUBLIC_HANDLE_ALPHABET).toBe(vectors.alphabet);
    expect(PUBLIC_HANDLE_ALPHABET).toHaveLength(32);
    for (const excluded of ["I", "L", "O", "U"]) {
      expect(PUBLIC_HANDLE_ALPHABET).not.toContain(excluded);
    }
  });

  it("computes the same check character for every vector", () => {
    expect(vectors.check_char.length).toBeGreaterThan(0);
    for (const { payload, check } of vectors.check_char) {
      expect(publicHandleCheckCharacter(payload), payload).toBe(check);
    }
  });

  it("encodes the same bytes to the same code", () => {
    expect(vectors.encode.length).toBeGreaterThan(0);
    for (const { bytes_hex, code } of vectors.encode) {
      expect(publicHandleFromBytes(hex(bytes_hex)), bytes_hex).toBe(code);
      expect(isCanonicalPublicHandle(code)).toBe(true);
    }
  });

  it("parses every accepted input to the same canonical code", () => {
    for (const { input, canonical } of vectors.parse_ok) {
      expect(parsePublicHandle(input), JSON.stringify(input)).toEqual({
        ok: true,
        wasla_code: canonical,
      });
    }
  });

  it("refuses every rejected input for the same named reason", () => {
    const reasons = new Set(vectors.parse_reject.map((v) => v.reason));
    expect([...reasons].sort()).toEqual(["bad_character", "bad_check_character", "bad_length"]);
    for (const { input, reason } of vectors.parse_reject) {
      expect(parsePublicHandle(input), JSON.stringify(input)).toEqual({ ok: false, reason });
    }
  });

  it("normalises the characters a person misreads", () => {
    expect(normalisePublicHandleInput(" wsl 04hm-asw9-k ")).toBe("04HMASW9K");
    expect(normalisePublicHandleInput("IiLlOo")).toBe("111100");
  });

  it("produces only canonical codes from random bytes", () => {
    for (let i = 0; i < 500; i += 1) {
      const code = publicHandleFromBytes(randomBytes(PUBLIC_HANDLE_RANDOM_BYTES));
      expect(code).toMatch(PUBLIC_HANDLE_PATTERN);
      expect(isCanonicalPublicHandle(code), code).toBe(true);
    }
  });

  it("detects every single-character substitution", () => {
    const code = publicHandleFromBytes(hex("0123456789"));
    const payload = code.replace(/^WSL-/, "").replace(/-/g, "").slice(0, 8);
    const check = code.at(-1) as string;
    for (let i = 0; i < payload.length; i += 1) {
      for (const ch of PUBLIC_HANDLE_ALPHABET) {
        if (ch === payload[i]) continue;
        const mutated = payload.slice(0, i) + ch + payload.slice(i + 1);
        expect(publicHandleCheckCharacter(mutated), mutated).not.toBe(check);
      }
    }
  });

  it("states the stored shape once, and the reference backend restates it exactly", () => {
    const rules = readFileSync(join(here, "..", "src/platform/persistence/row-rules.ts"), "utf8");
    const migration = readFileSync(
      join(here, "..", "db/migrations/0022_identity_public_handle.sql"),
      "utf8",
    );
    expect(rules).toContain(PUBLIC_HANDLE_PATTERN.source);
    expect(migration).toContain(`'${PUBLIC_HANDLE_PATTERN.source}'`);
  });
});

/** A random source that returns the queued byte strings first, then fresh bytes. */
function scripted(...queued: string[]) {
  const calls: number[] = [];
  const source = (size: number): Uint8Array => {
    calls.push(size);
    const next = queued.shift();
    return next === undefined ? randomBytes(size) : hex(next);
  };
  return { source, calls };
}

interface Backend {
  name: string;
  open(clock: FixedClock): Promise<{ store: Persistence; close(): Promise<void> }>;
}

const url = process.env.DATABASE_URL;
const backends: Backend[] = [
  {
    name: "memory",
    async open(clock) {
      return { store: memoryPersistence(clock), async close() {} };
    },
  },
];
if (url) {
  backends.push({
    name: "postgres",
    async open(clock) {
      const { Pool } = await import("pg");
      const pool = new Pool({ connectionString: url, max: 4 });
      await pool.query("truncate identity_public_handle");
      return {
        store: postgresPersistence(pool as never, clock),
        async close() {
          await pool.query("truncate identity_public_handle");
          await pool.end();
        },
      };
    },
  });
}

for (const backend of backends) {
  describe(`assigning a public handle on '${backend.name}'`, () => {
    let store: Persistence;
    let core: CoreApp;
    let close: () => Promise<void>;

    beforeAll(async () => {
      const clock = new FixedClock();
      const opened = await backend.open(clock);
      store = opened.store;
      close = opened.close;
      core = createCoreApp({ clock, persistence: store });
    });
    afterAll(async () => close());

    async function freshIdentity(): Promise<string> {
      const id = randomUUID();
      await store.identity.insertIdentity(identity(id), NO_SCOPE);
      return id;
    }

    it("issues a canonical code and returns the same one on every later call", async () => {
      const id = await freshIdentity();
      const first = await core.identity.assignPublicHandle(id, "corr-handle-1");
      expect(isCanonicalPublicHandle(first.wasla_code)).toBe(true);
      expect(first.qr_token_version).toBe(1);
      expect(first.qr_rotated_at).toBeNull();
      const { source, calls } = scripted();
      const again = await core.identity.assignPublicHandle(id, "corr-handle-2", source);
      expect(again.wasla_code).toBe(first.wasla_code);
      expect(calls, "an identity that has a handle draws no randomness").toEqual([]);
      expect((await store.identity.findPublicHandleByCode(first.wasla_code))?.identity_id).toBe(id);
    });

    it("refuses an identity that does not exist", async () => {
      await expect(core.identity.assignPublicHandle(randomUUID(), "corr-x")).rejects.toMatchObject({
        code: "not_found",
      });
    });

    it("retries a collision with an issued code and stops at the first free one", async () => {
      const holder = await freshIdentity();
      const taken = await core.identity.assignPublicHandle(
        holder,
        "corr-taken",
        scripted("a1a1a1a1a1").source,
      );
      expect(taken.wasla_code).toBe(publicHandleFromBytes(hex("a1a1a1a1a1")));

      const id = await freshIdentity();
      const { source, calls } = scripted("a1a1a1a1a1", "a1a1a1a1a1", "a1a1a1a1a1", "b2b2b2b2b2");
      const handle = await core.identity.assignPublicHandle(id, "corr-retry", source);
      expect(handle.wasla_code).toBe(publicHandleFromBytes(hex("b2b2b2b2b2")));
      expect(calls).toEqual([5, 5, 5, 5]);
    });

    it(`refuses after exactly ${PUBLIC_HANDLE_MAX_ATTEMPTS} collisions, and stores nothing`, async () => {
      const holder = await freshIdentity();
      await core.identity.assignPublicHandle(holder, "corr-taken-2", scripted("c3c3c3c3c3").source);

      const id = await freshIdentity();
      const { source, calls } = scripted(
        ...Array.from({ length: PUBLIC_HANDLE_MAX_ATTEMPTS + 2 }, () => "c3c3c3c3c3"),
      );
      await expect(core.identity.assignPublicHandle(id, "corr-exhaust", source)).rejects.toMatchObject(
        { code: "conflict" },
      );
      expect(calls).toHaveLength(PUBLIC_HANDLE_MAX_ATTEMPTS);
      expect(await store.identity.getPublicHandle(id)).toBeUndefined();
    });
  });
}

describe.skipIf(!url)("the schema's CHECK agrees with the domain", () => {
  let query: (sql: string, params: unknown[]) => Promise<unknown>;
  let end: () => Promise<void>;

  beforeAll(async () => {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: url, max: 1 });
    query = (sql, params) => pool.query(sql, params);
    end = () => pool.end();
  });
  afterAll(async () => end());

  const accepts = async (code: string) => {
    const result = (await query("select $1::text ~ $2::text as ok", [code, shape()])) as {
      rows: { ok: boolean }[];
    };
    return result.rows[0]?.ok;
  };
  // Read from the live catalog, not from this file, so the test measures the
  // constraint the database enforces.
  let cached: string | undefined;
  const shape = () => cached as string;

  it("reads the constraint from the catalog", async () => {
    const result = (await query(
      `select pg_get_constraintdef(oid) as def from pg_constraint
        where conname = 'identity_public_handle_wasla_code_check'`,
      [],
    )) as { rows: { def: string }[] };
    const def = result.rows[0]?.def ?? "";
    const match = /'(\^WSL-[^']+\$)'/.exec(def);
    expect(match, def).not.toBeNull();
    cached = match?.[1];
    expect(cached).toBe(PUBLIC_HANDLE_PATTERN.source);
  });

  it("accepts every vector and every random code the domain produces", async () => {
    for (const { code } of vectors.encode) expect(await accepts(code), code).toBe(true);
    for (let i = 0; i < 200; i += 1) {
      const code = publicHandleFromBytes(randomBytes(PUBLIC_HANDLE_RANDOM_BYTES));
      expect(await accepts(code), code).toBe(true);
    }
  });

  it("refuses the shapes the domain never stores", async () => {
    for (const code of [
      "wsl-04hm-asw9-k",
      "WSL-04HM-ASW9-U",
      "WSL-04HMASW9K",
      "WSL-04HM-ASW9",
      "XSL-04HM-ASW9-K",
      " WSL-04HM-ASW9-K",
    ]) {
      expect(await accepts(code), code).toBe(false);
    }
  });
});
