// The team picker's options: every loaded team except the ones to leave out
// (the teams a user is already in, or a project already has), sorted by name,
// with the team's organization as a second line. Two teams can share a name
// (teams are per organization); when name and organization still don't tell
// them apart, the start of the team's id is added.

import type { AdminOrg, AdminTeam } from "@/store/types";
import { sortComboboxOptions, type ComboboxOption } from "./combobox-options";

export const NO_ORG_LABEL = "No organization";

export function buildTeamOptions(
  teams: readonly AdminTeam[],
  orgs: readonly Pick<AdminOrg, "id" | "name">[],
  excludeTeamIds: Iterable<string | null | undefined> = [],
): ComboboxOption[] {
  const excluded = new Set(excludeTeamIds);
  const orgName = new Map(orgs.map((o) => [o.id, o.name]));

  const options = teams
    .filter((t) => !excluded.has(t.id))
    .map((t): ComboboxOption => ({
      value: t.id,
      label: t.name,
      // Legacy teams and teams made from the admin's Teams tab have no org; an
      // org id we have no name for (orgs not loaded yet) gets no line rather
      // than a guess.
      detail: t.orgId == null ? NO_ORG_LABEL : orgName.get(t.orgId),
    }));

  const key = (o: ComboboxOption) => `${o.label.trim().toLocaleLowerCase()}\n${(o.detail ?? "").toLocaleLowerCase()}`;
  const seen = new Map<string, number>();
  for (const o of options) seen.set(key(o), (seen.get(key(o)) ?? 0) + 1);
  for (const o of options) {
    if ((seen.get(key(o)) ?? 0) > 1) {
      const id = `id ${o.value.slice(0, 8)}`;
      o.detail = o.detail ? `${o.detail} · ${id}` : id;
    }
  }

  return sortComboboxOptions(options);
}
