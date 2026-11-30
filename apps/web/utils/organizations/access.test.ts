import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { hasOrgAdminAnalyticsConsent } from "@/utils/organizations/access";

vi.mock("@/utils/prisma");

describe("hasOrgAdminAnalyticsConsent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("denies consent given in a different organization than the caller's admin one", async () => {
    mockMemberships([
      { organizationId: "org-admin", targetConsents: false },
      { organizationId: "org-other", targetConsents: true },
    ]);

    await expect(hasOrgAdminAnalyticsConsent("admin", "target")).resolves.toBe(
      false,
    );
  });

  it("allows consent given in the caller's admin organization", async () => {
    mockMemberships([
      { organizationId: "org-admin", targetConsents: true },
      { organizationId: "org-other", targetConsents: false },
    ]);

    await expect(hasOrgAdminAnalyticsConsent("admin", "target")).resolves.toBe(
      true,
    );
  });
});

// The caller is an admin of "org-admin" and a plain member of "org-other".
// Evaluates the query's conditions so that dropping any of them fails a test.
function mockMemberships(
  targetMemberships: { organizationId: string; targetConsents: boolean }[],
) {
  const callerRoles: Record<string, string> = {
    "org-admin": "admin",
    "org-other": "member",
  };

  prisma.member.findFirst.mockImplementation((async ({ where }: any) => {
    const callerFilter = where.organization.members.some;
    const match = targetMemberships.find(
      (membership) =>
        where.emailAccountId === "target" &&
        (where.allowOrgAdminAnalytics === undefined ||
          membership.targetConsents === where.allowOrgAdminAnalytics) &&
        callerFilter.emailAccount.userId === "admin" &&
        callerFilter.role.in.includes(callerRoles[membership.organizationId]),
    );
    return match ? { id: match.organizationId } : null;
  }) as any);
}
