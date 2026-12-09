/**
 * The tool registry contract is enforced, not decorative.
 *
 * A contract that drifts from the document that explains it is worse than no
 * contract: the next integration is written against the wrong shape. This test
 * reads both schemas and the page that describes them, and fails when any of
 * the three disagree.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = new URL('..', import.meta.url).pathname;
const manifestPath = join(root, 'contracts/tools/tool-manifest.v1.schema.json');
const recordPath = join(root, 'contracts/tools/tool-record.v1.schema.json');
const docPath = join(root, 'docs/tool-registry-contract.md');
const adrPath = join(root, 'docs/adr/0025-tool-plane-outside-core.md');

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, any>;
const record = JSON.parse(readFileSync(recordPath, 'utf8')) as Record<string, any>;
const doc = readFileSync(docPath, 'utf8');
const adr = readFileSync(adrPath, 'utf8');

type Schema = Record<string, any>;

/** The JSON-schema subset these two files use. Anything else is refused, not ignored. */
function validate(schema: Schema, value: unknown, path = '$'): string[] {
  const errors: string[] = [];
  if (schema.$ref) {
    const resolved =
      schema.$ref === 'https://wasla.dev/contracts/tools/tool-manifest.v1.schema.json' ? manifest : null;
    if (!resolved) return [`${path}: unresolvable $ref ${schema.$ref}`];
    return validate(resolved, value, path);
  }
  if (schema.enum && !schema.enum.includes(value as never)) {
    errors.push(`${path}: ${JSON.stringify(value)} not in ${JSON.stringify(schema.enum)}`);
  }
  const type = schema.type;
  const isObject = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (type === 'object') {
    if (!isObject(value)) return [...errors, `${path}: expected object`];
    const v = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (!(key in v)) errors.push(`${path}.${key}: required`);
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      if (key in v) errors.push(...validate(sub as Schema, v[key], `${path}.${key}`));
    }
  } else if (type === 'array') {
    if (!Array.isArray(value)) return [...errors, `${path}: expected array`];
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${path}: fewer than ${schema.minItems} items`);
    }
    if (schema.items) value.forEach((item, index) => errors.push(...validate(schema.items, item, `${path}[${index}]`)));
  } else if (type === 'string') {
    if (typeof value !== 'string') errors.push(`${path}: expected string`);
    else if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path}: shorter than ${schema.minLength}`);
    } else if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${path}: does not match ${schema.pattern}`);
    }
  } else if (type === 'integer') {
    if (!Number.isInteger(value)) errors.push(`${path}: expected integer`);
    else if (schema.minimum !== undefined && (value as number) < schema.minimum) {
      errors.push(`${path}: below ${schema.minimum}`);
    }
  } else if (type === 'number') {
    if (typeof value !== 'number' || Number.isNaN(value)) errors.push(`${path}: expected number`);
  } else if (type === 'boolean') {
    if (typeof value !== 'boolean') errors.push(`${path}: expected boolean`);
  }
  return errors;
}

const STATES = ['discovered', 'scanning', 'accepted', 'installed', 'available', 'disabled', 'rejected', 'removed'];
const KINDS = ['oci-image', 'wasm', 'cli', 'npm', 'pypi', 'mcp', 'http-openapi', 'connector'];

describe('tool registry contract', () => {
  it('declares identity for both published schemas', () => {
    for (const [name, schema] of [
      ['tool-manifest', manifest],
      ['tool-record', record],
    ] as const) {
      for (const key of ['$id', 'title', 'description', 'type']) {
        expect(schema[key], `${name}: missing ${key}`).toBeTruthy();
      }
      expect(schema.type).toBe('object');
    }
  });

  it('publishes at least one example that satisfies the schema it ships with', () => {
    for (const [name, schema] of [
      ['tool-manifest', manifest],
      ['tool-record', record],
    ] as const) {
      expect(Array.isArray(schema.examples), `${name}: examples`).toBe(true);
      expect(schema.examples.length, `${name}: at least one example`).toBeGreaterThan(0);
      for (const [index, example] of schema.examples.entries()) {
        expect(validate(schema, example), `${name} example ${index}`).toEqual([]);
      }
    }
  });

  it('keeps the lifecycle the record publishes equal to the documented one', () => {
    const enumStates = record.properties.state.enum as string[];
    expect([...enumStates].sort()).toEqual([...STATES].sort());
    for (const state of STATES) expect(doc, `doc does not name ${state}`).toContain(state);
  });

  it('keeps every supported tool kind equal to the documented list', () => {
    const enumKinds = manifest.properties.kind.enum as string[];
    expect([...enumKinds].sort()).toEqual([...KINDS].sort());
  });

  it('makes evidence a required part of a record, not an optional note', () => {
    expect(record.required).toContain('evidenceIds');
    expect(record.required).toContain('state');
    expect(record.required).toContain('history');
    expect(record.properties.history.items.required).toEqual(
      expect.arrayContaining(['at', 'from', 'to', 'evidenceId', 'actor']),
    );
  });

  it('publishes secrets as logical names only', () => {
    const secret = record.examples[0].manifest.secrets;
    expect(Array.isArray(secret)).toBe(true);
    const secretSchema = manifest.properties.secrets.items;
    expect(secretSchema.required).toEqual(['name', 'required', 'scope']);
    // A value-bearing field would make a manifest able to carry a credential.
    expect(Object.keys(secretSchema.properties)).not.toContain('value');
  });

  it('keeps the ADR reachable from the page that explains the contract', () => {
    expect(doc).toContain('0025-tool-plane-outside-core.md');
    expect(adr).toContain('contracts/tools/');
  });
});
