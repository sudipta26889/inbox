/** @vitest-environment jsdom */

import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SystemType } from "@/generated/prisma/enums";

const mockUseRules = vi.fn();
const mockUseAccount = vi.fn();
const mockUseLabels = vi.fn();
const mockUseDialogState = vi.fn();
const mockSetOpen = vi.fn();
const mockSetInput = vi.fn();
const mockExecuteAsync = vi.fn();
const mockUseOrganizationMembership = vi.fn();

(globalThis as { React?: typeof React }).React = React;

vi.mock("next/link", () => ({
  default: ({
    children,
    href,
  }: {
    children: React.ReactNode;
    href: string;
  }) => <a href={href}>{children}</a>,
}));

vi.mock("@/hooks/useRules", () => ({
  useRules: () => mockUseRules(),
}));

vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => mockUseAccount(),
}));

vi.mock("@/hooks/useLabels", () => ({
  useLabels: () => mockUseLabels(),
}));

vi.mock("@/hooks/useOrganizationMembership", () => ({
  useOrganizationMembership: () => mockUseOrganizationMembership(),
}));

vi.mock("@/hooks/useDialogState", () => ({
  useDialogState: () => mockUseDialogState(),
}));

vi.mock("@/providers/ChatProvider", () => ({
  useChat: () => ({ setInput: mockSetInput }),
}));

vi.mock("@/env", () => ({
  env: new Proxy(
    {},
    {
      get: () => "",
    },
  ),
}));

vi.mock("@/utils/auth", () => ({
  auth: vi.fn(),
}));

vi.mock("@/components/ui/sidebar", () => ({
  useSidebar: () => ({ setOpen: mockSetOpen }),
}));

vi.mock("next-safe-action/hooks", () => ({
  useAction: () => ({ executeAsync: mockExecuteAsync, execute: vi.fn() }),
}));

vi.mock("./RuleDialog", () => ({
  RuleDialog: () => null,
}));

import { Rules } from "./Rules";

afterEach(() => {
  cleanup();
});

describe("Rules", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    mockUseRules.mockReturnValue({
      data: [
        {
          id: "system-rule-1",
          name: "Newsletter",
          instructions: "Auto-organize newsletters",
          enabled: true,
          runOnThreads: false,
          automate: true,
          actions: [],
          group: null,
          emailAccountId: "ea_1",
          createdAt: new Date("2026-03-01T00:00:00.000Z"),
          updatedAt: new Date("2026-03-01T00:00:00.000Z"),
          categoryFilterType: null,
          conditionalOperator: "OR",
          groupId: null,
          systemType: SystemType.NEWSLETTER,
          to: null,
          from: null,
          subject: null,
          body: null,
          promptText: null,
        },
        {
          id: "custom-rule-1",
          name: "Custom rule",
          instructions: "Handle a specific sender",
          enabled: true,
          runOnThreads: true,
          automate: true,
          actions: [],
          group: null,
          emailAccountId: "ea_1",
          createdAt: new Date("2026-03-02T00:00:00.000Z"),
          updatedAt: new Date("2026-03-02T00:00:00.000Z"),
          categoryFilterType: null,
          conditionalOperator: "OR",
          groupId: null,
          systemType: null,
          to: null,
          from: null,
          subject: null,
          body: null,
          promptText: null,
        },
      ],
      isLoading: false,
      error: null,
      mutate: vi.fn(),
    });

    mockUseOrganizationMembership.mockReturnValue({
      data: { adminOrganizations: [] },
    });
    mockUseAccount.mockReturnValue({
      emailAccountId: "ea_1",
      provider: "google",
    });
    mockUseLabels.mockReturnValue({ userLabels: [] });
    mockUseDialogState.mockReturnValue({
      data: undefined,
      isOpen: false,
      onOpen: vi.fn(),
      onClose: vi.fn(),
    });
  });

  it("hides delete for default rules", () => {
    render(<Rules />);

    const newsletterRow = screen.getByText("Newsletter").closest("tr");
    expect(newsletterRow).toBeTruthy();

    fireEvent.pointerDown(
      within(newsletterRow as HTMLElement).getByRole("button", {
        name: "Toggle menu",
      }),
      { button: 0, ctrlKey: false },
    );

    expect(screen.queryByText("Delete")).toBeNull();
  });

  it("still shows delete for custom rules", () => {
    render(<Rules />);

    const customRuleRow = screen.getByText("Custom rule").closest("tr");
    expect(customRuleRow).toBeTruthy();

    fireEvent.pointerDown(
      within(customRuleRow as HTMLElement).getByRole("button", {
        name: "Toggle menu",
      }),
      { button: 0, ctrlKey: false },
    );

    expect(screen.getByText("Delete")).toBeTruthy();
  });

  it("offers sharing only to organization admins, and not for default rules", () => {
    const { unmount } = render(<Rules />);
    openMenu("Custom rule");
    expect(screen.queryByText("Share with organization")).toBeNull();
    unmount();

    mockUseOrganizationMembership.mockReturnValue({
      data: { adminOrganizations: [{ id: "org-1", name: "Acme" }] },
    });
    render(<Rules />);
    openMenu("Newsletter");
    expect(screen.queryByText("Share with organization")).toBeNull();
  });

  it("warns about fixed recipients before sharing", () => {
    mockUseOrganizationMembership.mockReturnValue({
      data: { adminOrganizations: [{ id: "org-1", name: "Acme" }] },
    });
    const rules = mockUseRules();
    rules.data[1].actions = [
      { id: "action-1", type: "FORWARD", to: "books@example.com" },
    ];
    mockUseRules.mockReturnValue(rules);

    render(<Rules />);
    openMenu("Custom rule");
    fireEvent.click(screen.getByText("Share with organization"));

    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText(/Every member of Acme/)).toBeTruthy();
    expect(dialog.getByText("books@example.com")).toBeTruthy();
    expect(dialog.getByText(/patterns are not shared/)).toBeTruthy();
    expect(dialog.queryByText(/Sharing it turns it on/)).toBeNull();
  });

  it("says that sharing a disabled rule turns it on", () => {
    mockUseOrganizationMembership.mockReturnValue({
      data: { adminOrganizations: [{ id: "org-1", name: "Acme" }] },
    });
    const rules = mockUseRules();
    rules.data[1].enabled = false;
    mockUseRules.mockReturnValue(rules);

    render(<Rules />);
    openMenu("Custom rule");
    fireEvent.click(screen.getByText("Share with organization"));

    expect(screen.getByText(/Sharing it turns it on/)).toBeTruthy();
  });
});

function openMenu(ruleName: string) {
  const row = screen.getByText(ruleName).closest("tr") as HTMLElement;
  fireEvent.pointerDown(
    within(row).getByRole("button", { name: "Toggle menu" }),
    { button: 0, ctrlKey: false },
  );
}
