// The team picker's options (components/admin/team-picker.tsx).

import { describe, it, expect } from "vitest";
import { buildTeamOptions, NO_ORG_LABEL } from "./team-options";
import type { AdminTeam } from "@/store/types";

const team = (id: string, name: string, orgId: string | null = "org-a"): AdminTeam => ({ id, name, orgId, createdAt: "2026-01-01T00:00:00Z" });
const orgs = [{ id: "org-a", name: "Acme" }, { id: "org-b", name: "Beta" }];

describe("buildTeamOptions", () => {
  it("offers every team it is given: no cap, in name order", () => {
    const teams = Array.from({ length: 150 }, (_, i) => team(`t-${String(i).padStart(3, "0")}`, `Team ${150 - i}`));
    const options = buildTeamOptions(teams, orgs);
    expect(options).toHaveLength(150);
    expect(options[0].label).toBe("Team 1");
    expect(options[149].label).toBe("Team 150");
  });

  it("leaves out only the excluded ids (the user's own teams)", () => {
    const teams = [team("t-1", "Teleport"), team("t-2", "Ruby"), team("t-3", "Paul")];
    const options = buildTeamOptions(teams, orgs, ["t-2", null, undefined]);
    expect(options.map((o) => o.value)).toEqual(["t-3", "t-1"]);
  });

  it("puts the team's organization on the second line", () => {
    const [legacy, acme, unknown] = buildTeamOptions(
      [team("t-1", "A", null), team("t-2", "B", "org-a"), team("t-3", "C", "org-gone")],
      orgs,
    );
    expect(legacy.detail).toBe(NO_ORG_LABEL);
    expect(acme.detail).toBe("Acme");
    // An org we have no name for gets no line, not a guess.
    expect(unknown.detail).toBeUndefined();
  });

  it("two teams named SIIT in two orgs are told apart by their org", () => {
    const options = buildTeamOptions(
      [team("11111111-aaaa", "SIIT", "org-b"), team("22222222-bbbb", "SIIT", "org-a")],
      orgs,
    );
    expect(options.map((o) => [o.label, o.detail])).toEqual([["SIIT", "Acme"], ["SIIT", "Beta"]]);
  });

  it("same name in the same org (or orgs not loaded) adds the start of the id", () => {
    const options = buildTeamOptions(
      [team("11111111-aaaa", "SIIT"), team("22222222-bbbb", "siit "), team("33333333-cccc", "Other")],
      orgs,
    );
    const siit = options.filter((o) => o.label.trim().toLowerCase() === "siit");
    expect(siit.map((o) => o.detail).sort()).toEqual(["Acme · id 11111111", "Acme · id 22222222"]);
    expect(options.find((o) => o.label === "Other")?.detail).toBe("Acme");

    const noOrgs = buildTeamOptions([team("11111111-aaaa", "SIIT"), team("22222222-bbbb", "SIIT")], []);
    expect(noOrgs.map((o) => o.detail)).toEqual(["id 11111111", "id 22222222"]);
  });
});
