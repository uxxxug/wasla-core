import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { INGRESS_PRODUCERS } from "../src/platform/eventing/ingress.js";
import { normalizableEventTypes } from "../src/platform/eventing/normalize.js";

/**
 * CORE's ingress admits a producer the generic envelope does not list.
 *
 * `contracts/events/envelope.schema.json` names `wasla-core|wasla-move|
 * wasla-market` and the `core|move|market` prefixes. Since #128 the ingress map
 * also admits `wasla-trust` with `trust.*`. Widening the generic envelope is a
 * breaking change under R-3 (an enum value added; Move Pro vendors the file and
 * every event consumer depends on it), so it was not widened. Instead every
 * event a non-enveloped producer may submit ships its own self-contained
 * envelope schema whose `producer` and `event_type` are constants.
 *
 * Nothing enforced that arrangement: a new ingress producer, or a new `trust.*`
 * type with only a payload schema, would have been admitted at the edge with no
 * published contract describing its envelope. These tests close that gap
 * (docs/governance/CONTRACT_REGISTRY.md §2.1).
 */

const root = join(import.meta.dirname, "..");
const readJson = (f: string) => JSON.parse(readFileSync(join(root, f), "utf8")) as Record<string, any>;

const envelope = readJson("contracts/events/envelope.schema.json");
const registry = readJson("contracts/registry.json") as { contracts: Array<Record<string, any>> };
const enumerated: string[] = envelope.properties.producer.enum;
const typePattern = new RegExp(envelope.properties.event_type.pattern);
const accepted = normalizableEventTypes();

describe("ingress producers outside the generic envelope", () => {
  const outside = Object.entries(INGRESS_PRODUCERS).filter(([producer]) => !enumerated.includes(producer));

  it("the generic envelope still lists exactly the CORE/MOVE/MARKET producers (widening it is a breaking change)", () => {
    expect([...enumerated].sort()).toEqual(["wasla-core", "wasla-market", "wasla-move"]);
    // So the only producer outside it today is Trust. A second one must be argued
    // here, with its own contracts, not slipped into the map.
    expect(outside.map(([p]) => p)).toEqual(["wasla-trust"]);
  });

  for (const [producer, { prefix }] of outside) {
    describe(producer, () => {
      const types = accepted.filter((t) => t.startsWith(prefix));

      it(`CORE accepts at least one ${prefix}* type, and the generic pattern refuses the prefix`, () => {
        expect(types.length).toBeGreaterThan(0);
        for (const t of types) expect(typePattern.test(t)).toBe(false);
      });

      for (const type of types) {
        it(`${type}: registered, owned by ${producer}, and its schema is a complete envelope with constant producer and type`, () => {
          const entries = registry.contracts.filter((c) => c.kind === "event" && c.id.startsWith(`${type}.v`));
          expect(entries.length, `${type} is admitted at ingress but has no registry entry`).toBeGreaterThan(0);
          for (const entry of entries) {
            expect(entry.owner).toBe(producer);
            const schema = readJson(entry.file);
            // The envelope fields are all required and closed, like the generic one.
            expect([...schema.required].sort()).toEqual([...envelope.required].sort());
            expect(schema.additionalProperties).toBe(false);
            expect(Object.keys(schema.properties).sort()).toEqual(Object.keys(envelope.properties).sort());
            expect(schema.properties.producer).toEqual({ const: producer });
            expect(schema.properties.event_type).toEqual({ const: type });
            // Every other envelope field keeps the generic envelope's shape or narrows it to a constant.
            for (const field of ["event_id", "occurred_at", "correlation_id", "causation_id"]) {
              expect(schema.properties[field], field).toEqual(envelope.properties[field]);
            }
          }
        });
      }

      it("grants nothing: every admitted Trust schema pins grants_permissions to the constant false", () => {
        for (const type of types) {
          for (const entry of registry.contracts.filter((c) => c.kind === "event" && c.id.startsWith(`${type}.v`))) {
            const payload = readJson(entry.file).properties.payload;
            expect(payload.required).toContain("grants_permissions");
            expect(payload.properties.grants_permissions.const).toBe(false);
          }
        }
      });
    });
  }
});
