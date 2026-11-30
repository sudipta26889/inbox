import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import {
  getCallerEmailAccount,
  getMemberEmailAccount,
  hasOrgAdminAnalyticsConsent,
} from "@/utils/organizations/access";
import { getUsage } from "@/utils/redis/usage";
import UsagePage from "./page";

vi.mock("@/utils/prisma");
vi.mock("@/utils/organizations/access");
vi.mock("@/utils/redis/usage");
vi.mock("@/utils/auth", () => ({
  auth: vi.fn(async () => ({ user: { id: "admin" } })),
}));
vi.mock("@/utils/email-account", () => ({
  checkUserOwnsEmailAccount: vi.fn(async () => {
    throw new Error("Not the owner");
  }),
}));
vi.mock("@/utils/i18n/server", () => ({ initLingui: vi.fn() }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
vi.mock("@/app/(app)/[emailAccountId]/usage/usage", () => ({
  Usage: () => null,
}));

describe("UsagePage for an organization admin", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCallerEmailAccount).mockResolvedValue({ id: "ea_admin" });
    vi.mocked(getMemberEmailAccount).mockResolvedValue({ id: "ea_member" });
  });

  it("hides a member's usage without their consent", async () => {
    vi.mocked(hasOrgAdminAnalyticsConsent).mockResolvedValue(false);

    await expect(
      UsagePage({ params: Promise.resolve({ emailAccountId: "ea_member" }) }),
    ).rejects.toThrow("NOT_FOUND");

    expect(hasOrgAdminAnalyticsConsent).toHaveBeenCalledWith(
      "admin",
      "ea_member",
    );
    expect(prisma.emailAccount.findUnique).not.toHaveBeenCalled();
    expect(getUsage).not.toHaveBeenCalled();
  });
});
