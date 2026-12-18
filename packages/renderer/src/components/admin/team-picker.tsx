"use client";

import type { AdminOrg, AdminTeam } from "@/store/types";
import { buildTeamOptions } from "@/lib/team-options";
import { Combobox } from "@/components/ui/combobox";

// The "add to a team" picker shared by the admin's user drawer and a project's
// Members tab: every loaded team except `excludeTeamIds`, searchable, sorted by
// name, each with its organization underneath so two teams with one name can
// be told apart. The caller refreshes `teams` (loadAdminTeams) when it shows
// the picker; the list is never capped here.
export function TeamPicker({
  teams,
  orgs,
  excludeTeamIds,
  onSelect,
  defaultOpen,
  autoFocus,
  id,
  "aria-label": ariaLabel = "Team",
}: {
  teams: readonly AdminTeam[];
  orgs: readonly Pick<AdminOrg, "id" | "name">[];
  excludeTeamIds?: Iterable<string | null | undefined>;
  onSelect: (teamId: string) => void;
  defaultOpen?: boolean;
  autoFocus?: boolean;
  id?: string;
  "aria-label"?: string;
}) {
  return (
    <Combobox
      id={id}
      aria-label={ariaLabel}
      value=""
      options={buildTeamOptions(teams, orgs, excludeTeamIds)}
      onChange={(teamId) => { if (teamId) onSelect(teamId); }}
      placeholder="Select team…"
      searchPlaceholder="Search teams…"
      searchLabel="Search teams"
      emptyText="No team found."
      defaultOpen={defaultOpen}
      autoFocus={autoFocus}
    />
  );
}
