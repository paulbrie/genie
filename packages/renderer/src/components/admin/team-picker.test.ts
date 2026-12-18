// The team picker as rendered: the user drawer reads the teams again when it
// opens (the stale list was why teams made since the Users tab opened were
// missing), and the combobox filters, sorts and picks by keyboard.

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";

vi.mock("@/lib/ws", () => ({
  wsSend: vi.fn(),
  wsRequest: vi.fn(),
  onWsClose: vi.fn(),
}));

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { wsSend } from "@/lib/ws";
import type { AdminTeam, AdminUser } from "@/store/types";
import { UserDrawer } from "./admin-users";
import { TeamPicker } from "./team-picker";

const team = (id: string, name: string, orgId: string | null = "org-a"): AdminTeam => ({ id, name, orgId, createdAt: "2026-01-01T00:00:00Z" });
const orgs = [{ id: "org-a", name: "Acme", createdBy: null, createdAt: "" }, { id: "org-b", name: "Beta", createdBy: null, createdAt: "" }];
const teams = [
  team("t-teleport", "Teleport"),
  team("t-siit-1", "SIIT", "org-a"),
  team("t-tenders", "Tenders"),
  team("t-siit-2", "SIIT", "org-b"),
  team("t-tender", "tender", null),
  team("t-kpmg", "KPMG - Transfer Prices"),
];
const user = { id: "u-1", name: "Ana", email: "ana@example.com", validated: true, role: "user", createdAt: "2026-01-01T00:00:00Z" } as AdminUser;

let container: HTMLDivElement;
let root: Root;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // jsdom has no layout: Radix's popper measures with ResizeObserver and cmdk
  // scrolls the active option into view.
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= function () {};
});

beforeEach(() => {
  vi.mocked(wsSend).mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

function render(el: React.ReactElement) {
  act(() => root.render(el));
}

const optionLabels = () =>
  [...document.querySelectorAll('[role="option"]')].map((o) => o.textContent);

function type(text: string) {
  const input = document.querySelector<HTMLInputElement>('input[cmdk-input]')!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setValue.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function key(k: string) {
  const input = document.querySelector<HTMLInputElement>('input[cmdk-input]')!;
  act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })); });
}

describe("UserDrawer", () => {
  it("asks for the teams again when it opens, and again for another user", () => {
    render(createElement(UserDrawer, { user, teams, teamMembers: [], orgs, onClose: () => {} }));
    expect(wsSend).toHaveBeenCalledWith("admin:teams:list", {});
    vi.mocked(wsSend).mockClear();

    render(createElement(UserDrawer, { user: { ...user, id: "u-2" }, teams, teamMembers: [], orgs, onClose: () => {} }));
    expect(wsSend).toHaveBeenCalledWith("admin:teams:list", {});
  });

  it("offers every team but the ones the user is in, by name, with their org", () => {
    const teamMembers = [{ id: "m-1", teamId: "t-teleport", userId: "u-1", role: "member" as const, joinedAt: "" }];
    render(createElement(UserDrawer, { user, teams, teamMembers, orgs, onClose: () => {} }));
    const addButton = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Add to Team"))!;
    act(() => addButton.click());

    const trigger = document.querySelector<HTMLButtonElement>('button[role="combobox"]')!;
    expect(trigger.getAttribute("aria-label")).toBe("Add to team");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);

    act(() => trigger.click());
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(optionLabels()).toEqual([
      "KPMG - Transfer PricesAcme",
      "SIITAcme",
      "SIITBeta",
      "tenderNo organization",
      "TendersAcme",
    ]);
  });
});

describe("TeamPicker", () => {
  it("filters as you type, shows the empty text, and picks with the keyboard", () => {
    const onSelect = vi.fn();
    render(createElement(TeamPicker, { teams, orgs, excludeTeamIds: ["t-kpmg"], onSelect, defaultOpen: true }));
    expect(optionLabels()).toHaveLength(5);

    type("TEND");
    expect(optionLabels()).toEqual(["tenderNo organization", "TendersAcme"]);

    type("siit beta");
    expect(optionLabels()).toEqual(["SIITBeta"]);

    type("zzz");
    expect(optionLabels()).toEqual([]);
    expect(document.body.textContent).toContain("No team found.");

    type("siit");
    key("ArrowDown");
    key("Enter");
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("t-siit-2");
    expect(document.querySelector('[role="option"]')).toBeNull();
  });
});
