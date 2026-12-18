// Pure option helpers behind <Combobox> (components/ui/combobox.tsx): sorting
// and the search filter live here so they can be unit-tested without a DOM.

export interface ComboboxOption {
  /** Stable, unique key (an id). Never shown. */
  value: string;
  /** The main line, matched by the search. */
  label: string;
  /** An optional second line (e.g. the team's organization), also searched. */
  detail?: string;
}

const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

/** Sorts by label case- and accent-insensitively, then by detail, then by value,
 *  so options with the same name always come out in the same order. */
export function sortComboboxOptions<T extends ComboboxOption>(options: readonly T[]): T[] {
  return [...options].sort(
    (a, b) =>
      collator.compare(a.label, b.label) ||
      collator.compare(a.detail ?? "", b.detail ?? "") ||
      (a.value < b.value ? -1 : a.value > b.value ? 1 : 0),
  );
}

/** Case-insensitive substring match, word by word, in any order. Every word must
 *  be in the label or the detail line, and at least one in the label: "siit"
 *  finds the teams named SIIT, not every team of an org called "SIIT Group",
 *  while "siit north" picks the SIIT of Northwind. An empty query keeps all. */
export function filterComboboxOptions<T extends ComboboxOption>(options: readonly T[], query: string): T[] {
  const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...options];
  return options.filter((o) => {
    const label = o.label.toLocaleLowerCase();
    const detail = (o.detail ?? "").toLocaleLowerCase();
    return words.some((w) => label.includes(w)) && words.every((w) => label.includes(w) || detail.includes(w));
  });
}
