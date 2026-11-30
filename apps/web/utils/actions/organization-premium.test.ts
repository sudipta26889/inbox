import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import {
  handleInvitationAction,
  removeMemberAction,
} from "@/utils/actions/organization";
import {
  claimPendingPremiumInvite,
  removeUserFromPremium,
} from "@/utils/premium/seats";

vi.mock("@/utils/prisma");
vi.mock("@/utils/premium/seats");
vi.mock("@/utils/team-comments/events", () => ({
  publishConversationChange: vi.fn(),
}));
vi.mock("@/utils/auth", () => ({
  auth: vi.fn(async () => ({ user: { id: "u1", email: "test@test.com" } })),
}));
vi.mock("@/env", async () => {
  const actual = await vi.importActual<typeof import("@/env")>("@/env");

  return {
    ...actual,
    env: { ...actual.env, NEXT_PUBLIC_BYPASS_PREMIUM_CHECKS: false },
  };
});

describe("organization premium seat on accept", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.invitation.findUnique.mockResolvedValue({
      id: "inv_1",
      organizationId: "org_1",
      email: "user@test.com",
      role: "member",
      status: "pending",
      expiresAt: new Date(Date.now() + 1000 * 60 * 60),
    } as any);
    prisma.emailAccount.findFirst.mockResolvedValue({ id: "ea_user" } as any);
    prisma.member.findUnique.mockResolvedValue(null);
    prisma.member.create.mockResolvedValue({ id: "mem_1" } as any);
    prisma.organizationRule.findMany.mockResolvedValue([]);
    mockOrganizationPremium("premium_org");
  });

  it.each([
    null,
    "premium_org",
  ])("claims the seat when the user's premium is %s", async (premiumId) => {
    mockUserPremium(premiumId);

    await handleInvitationAction({ invitationId: "inv_1" });

    expect(claimPendingPremiumInvite).toHaveBeenCalledWith({
      premiumId: "premium_org",
      visitorId: "u1",
      email: "user@test.com",
    });
  });

  it("leaves a user on a different premium alone", async () => {
    mockUserPremium("premium_own");

    const res = await handleInvitationAction({ invitationId: "inv_1" });

    expect(res?.data).toEqual({ organizationId: "org_1" });
    expect(claimPendingPremiumInvite).not.toHaveBeenCalled();
  });
});

describe("organization premium seat on member removal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.member.findUnique.mockResolvedValue({
      id: "mem_target",
      emailAccountId: "ea_user",
      organizationId: "org_1",
      role: "member",
    } as any);
    mockOrganizationPremium("premium_org");
  });

  it("disconnects the seat when no other membership shares the premium", async () => {
    mockUserPremium("premium_org");

    await removeMemberAction({ memberId: "mem_target" });

    expect(removeUserFromPremium).toHaveBeenCalledWith({
      premiumId: "premium_org",
      visitorId: "u1",
    });
  });

  it("keeps the seat while another organization shares the premium", async () => {
    mockUserPremium("premium_org");
    mockOrganizationPremium("premium_org", { hasOtherMembership: true });

    await removeMemberAction({ memberId: "mem_target" });

    expect(prisma.member.delete).toHaveBeenCalled();
    expect(removeUserFromPremium).not.toHaveBeenCalled();
  });

  it("leaves a user on a different premium alone", async () => {
    mockUserPremium("premium_own");

    await removeMemberAction({ memberId: "mem_target" });

    expect(prisma.member.delete).toHaveBeenCalled();
    expect(removeUserFromPremium).not.toHaveBeenCalled();
  });
});

// member.findFirst serves three lookups, told apart by their filters.
function mockOrganizationPremium(
  premiumId: string,
  { hasOtherMembership = false } = {},
) {
  prisma.member.findFirst.mockImplementation((async ({ where }: any) => {
    // another membership of the user on this premium
    if (where.id?.not) return hasOtherMembership ? { id: "mem_other" } : null;
    // the organization owner's premium
    if (where.role === "owner") {
      return { emailAccount: { user: { premium: { id: premiumId } } } };
    }
    // the caller's own membership
    return { role: "owner", emailAccountId: "ea_admin" };
  }) as any);
}

function mockUserPremium(premiumId: string | null) {
  prisma.emailAccount.findUnique.mockResolvedValue({
    email: "user@test.com",
    user: { id: "u1", premiumId },
    account: { userId: "u1", provider: "google" },
  } as any);
}
