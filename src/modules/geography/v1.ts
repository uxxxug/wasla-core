/**
 * The core-v1 wire shapes of geography, and nothing more.
 *
 * The domain carries more than v1 documents (English names, city codes,
 * legacy codes, coordinate sources, locale, time zone, provenance). The
 * published contract `contracts/openapi/core-v1.yaml` is vendored
 * byte-identically by consumers and its response schemas are closed, so v1
 * answers with exactly the documented properties: each projection below names
 * them explicitly, and a field added to the domain cannot leak onto the wire
 * by accident. Exposing the new fields is an owner decision recorded in
 * docs/geography-contract-decision.md (additive v1 refresh vs. /v2).
 */
import type { City, Country, Region, ServiceArea } from "./domain.js";

export interface CountryV1 {
  country_code: string;
  name: string;
  default_currency: string;
  status: Country["status"];
}
export interface RegionV1 {
  region_id: string;
  country_code: string;
  code: string;
  name: string;
  status: Region["status"];
}
export interface CityV1 {
  city_id: string;
  region_id: string;
  country_code: string;
  name: string;
  latitude: number;
  longitude: number;
  status: City["status"];
}
export interface ServiceAreaV1 {
  service_area_id: string;
  city_id: string;
  country_code: string;
  name: string;
  centre_latitude: number;
  centre_longitude: number;
  radius_metres: number;
  status: ServiceArea["status"];
}

export const countryV1 = (c: Country): CountryV1 => ({
  country_code: c.country_code,
  name: c.name,
  default_currency: c.default_currency,
  status: c.status,
});

export const regionV1 = (r: Region): RegionV1 => ({
  region_id: r.region_id,
  country_code: r.country_code,
  code: r.code,
  name: r.name,
  status: r.status,
});

export const cityV1 = (c: City): CityV1 => ({
  city_id: c.city_id,
  region_id: c.region_id,
  country_code: c.country_code,
  name: c.name,
  latitude: c.latitude,
  longitude: c.longitude,
  status: c.status,
});

export const serviceAreaV1 = (a: ServiceArea): ServiceAreaV1 => ({
  service_area_id: a.service_area_id,
  city_id: a.city_id,
  country_code: a.country_code,
  name: a.name,
  centre_latitude: a.centre_latitude,
  centre_longitude: a.centre_longitude,
  radius_metres: a.radius_metres,
  status: a.status,
});
