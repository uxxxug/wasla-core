/**
 * The Saudi National Address shape (SPL component rules). Pure: no storage.
 * Example values are fictional; they are checked for shape, not existence.
 */
import { describe, expect, it } from "vitest";
import {
  normaliseDigits,
  normaliseShortAddress,
  saudiNationalAddressProblems,
  type StructuredAddress,
} from "../src/modules/geography/address.js";

const base: StructuredAddress = {
  country_code: "SA",
  city_id: null,
  district_id: null,
  city_name: "مدينة الاختبار",
  district_name: "حي الاختبار",
  street: "شارع الاختبار",
  building_number: "1234",
  additional_number: "5678",
  postal_code: "12345",
  short_address: null,
};

describe("Saudi National Address validation", () => {
  it("accepts the full form and the short-address form", () => {
    expect(saudiNationalAddressProblems(base)).toEqual([]);
    expect(
      saudiNationalAddressProblems({ ...base, building_number: null, postal_code: null, short_address: "abcd 1234" }),
    ).toEqual([]);
  });

  it("normalises Arabic-Indic digits instead of refusing them", () => {
    expect(normaliseDigits("١٢٣٤")).toBe("1234");
    expect(normaliseDigits("۱۲۳۴۵")).toBe("12345");
    expect(saudiNationalAddressProblems({ ...base, building_number: "١٢٣٤", postal_code: "١٢٣٤٥" })).toEqual([]);
    expect(normaliseShortAddress("abcd ١٢٣٤")).toBe("ABCD1234");
  });

  const refusals: [string, Partial<StructuredAddress>, RegExp][] = [
    ["a 3-digit building number", { building_number: "123" }, /building_number must be 4 digits/],
    ["a 5-digit additional number", { additional_number: "12345" }, /additional_number must be 4 digits/],
    ["a 4-digit postal code", { postal_code: "1234" }, /postal_code must be 5 digits/],
    ["letters in a postal code", { postal_code: "12a45" }, /postal_code must be 5 digits/],
    ["a short address in the wrong order", { short_address: "1234ABCD" }, /short_address must be 4 letters/],
    ["another country", { country_code: "AE" }, /must be SA/],
    ["neither form", { building_number: null }, /needs a short_address/],
    ["a blank street", { street: " " }, /street must be null or non-empty/],
  ];
  for (const [what, change, message] of refusals) {
    it(`refuses ${what}`, () => {
      expect(saudiNationalAddressProblems({ ...base, ...change }).join("\n")).toMatch(message);
    });
  }
});
