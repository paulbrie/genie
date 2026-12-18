// The combobox's sort and search filter (components/ui/combobox.tsx).

import { describe, it, expect } from "vitest";
import { filterComboboxOptions, sortComboboxOptions, type ComboboxOption } from "./combobox-options";

const opt = (value: string, label: string, detail?: string): ComboboxOption => ({ value, label, detail });

describe("sortComboboxOptions", () => {
  it("sorts by label ignoring case, with numbers in numeric order", () => {
    const sorted = sortComboboxOptions([opt("1", "tender"), opt("2", "ANT Team"), opt("3", "Tenders"), opt("4", "alpha"), opt("5", "Team 10"), opt("6", "Team 9")]);
    expect(sorted.map((o) => o.label)).toEqual(["alpha", "ANT Team", "Team 9", "Team 10", "tender", "Tenders"]);
  });

  it("orders same-name options by detail, then by value, and leaves the input alone", () => {
    const input = [opt("b", "SIIT", "Zeta"), opt("c", "SIIT"), opt("a", "SIIT", "Acme")];
    const sorted = sortComboboxOptions(input);
    expect(sorted.map((o) => o.value)).toEqual(["c", "a", "b"]);
    expect(input.map((o) => o.value)).toEqual(["b", "c", "a"]);
  });
});

describe("filterComboboxOptions", () => {
  const options = [opt("1", "SIIT", "SIIT Org"), opt("2", "Tenders", "Acme"), opt("3", "tender"), opt("4", "Dan's Team", "Acme")];

  it("keeps everything for an empty or blank query", () => {
    expect(filterComboboxOptions(options, "")).toHaveLength(4);
    expect(filterComboboxOptions(options, "   ")).toHaveLength(4);
  });

  it("matches a substring of the label, ignoring case", () => {
    expect(filterComboboxOptions(options, "TENDER").map((o) => o.value)).toEqual(["2", "3"]);
    expect(filterComboboxOptions(options, "an's").map((o) => o.value)).toEqual(["4"]);
  });

  it("the detail line narrows a name match but never matches on its own", () => {
    expect(filterComboboxOptions(options, "acme")).toEqual([]);
    expect(filterComboboxOptions(options, "acme tend").map((o) => o.value)).toEqual(["2"]);
    expect(filterComboboxOptions(options, "org siit").map((o) => o.value)).toEqual(["1"]);
  });

  it("a name that is also an org's name finds the team, not the org's other teams", () => {
    const withOrg = [opt("1", "SIIT", "Northwind"), opt("2", "SIIT", "SIIT Group"), opt("3", "Security", "SIIT Group")];
    expect(filterComboboxOptions(withOrg, "siit").map((o) => o.value)).toEqual(["1", "2"]);
    expect(filterComboboxOptions(withOrg, "siit north").map((o) => o.value)).toEqual(["1"]);
  });

  it("needs every word to match", () => {
    expect(filterComboboxOptions(options, "tend kpmg")).toEqual([]);
  });

  it("returns nothing when nothing matches (the list shows its empty text)", () => {
    expect(filterComboboxOptions(options, "kpmg")).toEqual([]);
  });
});
