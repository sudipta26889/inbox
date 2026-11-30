// @vitest-environment jsdom

import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockUseSWR = vi.fn();
const mockUseAccount = vi.fn();
const mockUseParams = vi.fn();

vi.mock("next/navigation", () => ({
  useParams: () => mockUseParams(),
}));

vi.mock("swr", () => ({
  default: (...args: Parameters<typeof mockUseSWR>) => mockUseSWR(...args),
}));

vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => mockUseAccount(),
}));

describe("useOrganizationMembership", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseParams.mockReturnValue({});
    mockUseSWR.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: undefined,
      mutate: vi.fn(),
    });
  });

  it("reports loading while the email account context is still resolving", async () => {
    mockUseAccount.mockReturnValue({ emailAccountId: "", isLoading: true });

    const { useOrganizationMembership } = await import(
      "./useOrganizationMembership"
    );
    const { result } = renderHook(() => useOrganizationMembership());

    expect(mockUseSWR).toHaveBeenCalledWith(null);
    expect(result.current.isLoading).toBe(true);
    expect(result.current.data).toBeUndefined();
  });

  it("fetches membership once the email account is resolved", async () => {
    mockUseAccount.mockReturnValue({
      emailAccountId: "account-1",
      isLoading: false,
    });
    mockUseSWR.mockReturnValue({
      data: { role: "ADMIN" },
      isLoading: false,
      error: undefined,
      mutate: vi.fn(),
    });

    const { useOrganizationMembership } = await import(
      "./useOrganizationMembership"
    );
    const { result } = renderHook(() => useOrganizationMembership());

    expect(mockUseSWR).toHaveBeenCalledWith([
      "/api/user/organization-membership",
      "account-1",
    ]);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.data).toEqual({ role: "ADMIN" });
  });

  it("names the organization from the page's route", async () => {
    mockUseAccount.mockReturnValue({
      emailAccountId: "account-1",
      isLoading: false,
    });
    mockUseParams.mockReturnValue({ organizationId: "org-2" });

    const { useOrganizationMembership } = await import(
      "./useOrganizationMembership"
    );
    renderHook(() => useOrganizationMembership());

    expect(mockUseSWR).toHaveBeenCalledWith([
      "/api/user/organization-membership?organizationId=org-2",
      "account-1",
    ]);
  });

  it("is not loading when the context resolved without an email account", async () => {
    mockUseAccount.mockReturnValue({ emailAccountId: "", isLoading: false });

    const { useOrganizationMembership } = await import(
      "./useOrganizationMembership"
    );
    const { result } = renderHook(() => useOrganizationMembership());

    expect(mockUseSWR).toHaveBeenCalledWith(null);
    expect(result.current.isLoading).toBe(false);
  });
});
