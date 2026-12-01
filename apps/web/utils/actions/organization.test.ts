import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { publishConversationChange } from "@/utils/team-comments/events";
import {
  cancelInvitationAction,
  removeMemberAction,
  transferOwnershipAction,
  updateAnalyticsConsentAction,
  updateMemberRoleAction,
} from "@/utils/actions/organization";

vi.mock("@/utils/prisma");
vi.mock("@/utils/team-comments/events", () => ({
  publishConversationChange: vi.fn(),
}));
vi.mock("@/utils/auth", () => ({
  auth: vi.fn(async () => ({
    user: { id: "user-1", email: "admin@example.com" },
  })),
}));

describe("updateMemberRoleAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("promotes a member to admin when the caller is an organization admin", async () => {
    prisma.member.findUnique.mockResolvedValue({
      id: "member-1",
      emailAccountId: "email-account-2",
      organizationId: "org-1",
      role: "member",
    } as any);
    prisma.member.findFirst.mockResolvedValue({
      role: "admin",
      emailAccountId: "email-account-1",
    } as any);
    prisma.member.update.mockResolvedValue({
      id: "member-1",
      role: "admin",
    } as any);

    const result = await updateMemberRoleAction({
      memberId: "member-1",
      role: "admin",
    });

    expect(prisma.member.update).toHaveBeenCalledWith({
      where: { id: "member-1" },
      data: { role: "admin" },
      select: { id: true, role: true },
    });
    expect(result?.data).toEqual({
      id: "member-1",
      role: "admin",
    });
  });

  it("prevents callers from changing their own role", async () => {
    prisma.member.findUnique.mockResolvedValue({
      id: "member-1",
      emailAccountId: "email-account-1",
      organizationId: "org-1",
      role: "admin",
    } as any);
    prisma.member.findFirst.mockResolvedValue({
      role: "owner",
      emailAccountId: "email-account-1",
    } as any);

    const result = await updateMemberRoleAction({
      memberId: "member-1",
      role: "member",
    });

    expect(result?.serverError).toBe("You cannot change your own role.");
    expect(prisma.member.update).not.toHaveBeenCalled();
  });

  it("does not allow owners to be reassigned", async () => {
    prisma.member.findUnique.mockResolvedValue({
      id: "member-2",
      emailAccountId: "email-account-2",
      organizationId: "org-1",
      role: "owner",
    } as any);
    prisma.member.findFirst.mockResolvedValue({
      role: "owner",
      emailAccountId: "email-account-1",
    } as any);

    const result = await updateMemberRoleAction({
      memberId: "member-2",
      role: "admin",
    });

    expect(result?.serverError).toBe(
      "Organization owners cannot be reassigned.",
    );
    expect(prisma.member.update).not.toHaveBeenCalled();
  });
});

describe("removeMemberAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.conversation.findMany.mockResolvedValue([]);
  });

  it("deletes the member's org rule copies scoped to the organization, leaving personal rules untouched", async () => {
    prisma.member.findUnique.mockResolvedValue({
      id: "member-2",
      emailAccountId: "email-account-2",
      organizationId: "org-1",
      role: "member",
    } as any);
    prisma.member.findFirst.mockResolvedValue({
      role: "owner",
      emailAccountId: "email-account-1",
      emailAccount: { user: { premium: null } },
    } as any);
    prisma.rule.deleteMany.mockResolvedValue({ count: 2 } as any);
    prisma.member.delete.mockResolvedValue({} as any);
    prisma.conversation.findMany.mockResolvedValue([
      { id: "shared-1" },
    ] as Awaited<ReturnType<typeof prisma.conversation.findMany>>);

    const result = await removeMemberAction({ memberId: "member-2" });

    expect(result?.serverError).toBeUndefined();
    expect(prisma.rule.deleteMany).toHaveBeenCalledWith({
      where: {
        emailAccountId: "email-account-2",
        organizationRule: { organizationId: "org-1" },
      },
    });
    expect(prisma.member.delete).toHaveBeenCalledWith({
      where: { id: "member-2" },
    });
    expect(prisma.conversation.findMany).toHaveBeenCalledWith({
      where: {
        status: "ACTIVE",
        OR: [
          { publisher: { id: "member-2" } },
          {
            participants: {
              some: { member: { id: "member-2" } },
            },
          },
        ],
      },
      select: { id: true },
    });
    expect(publishConversationChange).toHaveBeenCalledTimes(1);
    expect(publishConversationChange).toHaveBeenCalledWith(
      "shared-1",
      expect.anything(),
    );
    expect(
      vi.mocked(publishConversationChange).mock.invocationCallOrder[0],
    ).toBeGreaterThan(prisma.member.delete.mock.invocationCallOrder[0]);
  });

  it("removes a member with no shared conversations without publishing", async () => {
    prisma.member.findUnique.mockResolvedValue({
      id: "member-2",
      emailAccountId: "email-account-2",
      organizationId: "org-1",
      role: "member",
    } as any);
    prisma.member.findFirst.mockResolvedValue({
      role: "owner",
      emailAccountId: "email-account-1",
      emailAccount: { user: { premium: null } },
    } as any);
    prisma.member.delete.mockResolvedValue({} as any);

    const result = await removeMemberAction({ memberId: "member-2" });

    expect(result?.serverError).toBeUndefined();
    expect(prisma.member.delete).toHaveBeenCalledWith({
      where: { id: "member-2" },
    });
    expect(publishConversationChange).not.toHaveBeenCalled();
  });

  it("prevents callers from removing themselves", async () => {
    prisma.member.findUnique.mockResolvedValue({
      id: "member-1",
      emailAccountId: "email-account-1",
      organizationId: "org-1",
      role: "admin",
    } as any);
    prisma.member.findFirst.mockResolvedValue({
      role: "owner",
      emailAccountId: "email-account-1",
    } as any);

    const result = await removeMemberAction({
      memberId: "member-1",
    });

    expect(result?.serverError).toBe(
      "You cannot remove yourself from the organization.",
    );
    expect(prisma.member.delete).not.toHaveBeenCalled();
  });

  it("only lets owners remove other owners", async () => {
    prisma.member.findUnique.mockResolvedValue({
      id: "member-2",
      emailAccountId: "email-account-2",
      organizationId: "org-1",
      role: "owner",
    } as any);
    prisma.member.findFirst.mockResolvedValue({
      role: "admin",
      emailAccountId: "email-account-1",
    } as any);

    const result = await removeMemberAction({
      memberId: "member-2",
    });

    expect(result?.serverError).toBe("Only owners can remove other owners.");
    expect(prisma.member.delete).not.toHaveBeenCalled();
  });
});

describe("transferOwnershipAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.member.update.mockResolvedValue({} as any);
    prisma.$transaction.mockResolvedValue([] as any);
  });

  it("transfers ownership to another member and demotes the caller to admin", async () => {
    prisma.member.findUnique.mockResolvedValue({
      id: "member-2",
      emailAccountId: "email-account-2",
      organizationId: "org-1",
      role: "admin",
    } as any);
    prisma.member.findFirst.mockResolvedValue({
      id: "member-1",
      role: "owner",
      emailAccountId: "email-account-1",
    } as any);

    const result = await transferOwnershipAction({
      organizationId: "org-1",
      memberId: "member-2",
    });

    expect(prisma.$transaction).toHaveBeenCalledWith([
      expect.anything(),
      expect.anything(),
    ]);
    expect(prisma.member.update).toHaveBeenNthCalledWith(1, {
      where: { id: "member-2" },
      data: { role: "owner" },
    });
    expect(prisma.member.update).toHaveBeenNthCalledWith(2, {
      where: { id: "member-1" },
      data: { role: "admin" },
    });
    expect(result?.data).toEqual({ id: "member-2", role: "owner" });
  });

  it("blocks admins from transferring ownership", async () => {
    prisma.member.findUnique.mockResolvedValue({
      id: "member-2",
      emailAccountId: "email-account-2",
      organizationId: "org-1",
      role: "member",
    } as any);
    prisma.member.findFirst.mockResolvedValue(null);

    const result = await transferOwnershipAction({
      organizationId: "org-1",
      memberId: "member-2",
    });

    expect(result?.serverError).toBe(
      "Only organization owners can transfer ownership.",
    );
    expect(prisma.member.update).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("prevents transferring ownership to yourself", async () => {
    prisma.member.findUnique.mockResolvedValue({
      id: "member-1",
      emailAccountId: "email-account-1",
      organizationId: "org-1",
      role: "owner",
    } as any);
    prisma.member.findFirst.mockResolvedValue({
      id: "member-1",
      role: "owner",
      emailAccountId: "email-account-1",
    } as any);

    const result = await transferOwnershipAction({
      organizationId: "org-1",
      memberId: "member-1",
    });

    expect(result?.serverError).toBe("You already own this organization.");
    expect(prisma.member.update).not.toHaveBeenCalled();
  });
});

describe("updateAnalyticsConsentAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.emailAccount.findUnique.mockResolvedValue({
      email: "admin@example.com",
      account: { userId: "user-1", provider: "google" },
    } as any);
  });

  it("changes consent only for the named organization", async () => {
    const members = [
      { id: "member-1", organizationId: "org-1", allowed: false },
      { id: "member-2", organizationId: "org-2", allowed: false },
    ];
    prisma.member.findUnique.mockImplementation(
      (async ({ where }: any) =>
        members.find(
          (member) =>
            member.organizationId ===
            where.organizationId_emailAccountId.organizationId,
        ) ?? null) as any,
    );
    prisma.member.update.mockImplementation((async ({ where, data }: any) => {
      const member = members.find(({ id }) => id === where.id);
      if (member) member.allowed = data.allowOrgAdminAnalytics;
    }) as any);

    const result = await updateAnalyticsConsentAction("email-account-1", {
      organizationId: "org-2",
      allowOrgAdminAnalytics: true,
    });

    expect(result?.data).toEqual({ success: true });
    expect(members.map(({ allowed }) => allowed)).toEqual([false, true]);
  });
});

describe("cancelInvitationAction", () => {
  const invitation = {
    id: "invitation-1",
    organizationId: "org-1",
    status: "pending",
    email: "invitee@example.com",
  };
  let info: MockInstance;
  let warn: MockInstance;

  beforeEach(() => {
    vi.clearAllMocks();
    info = vi.spyOn(console, "log");
    warn = vi.spyOn(console, "warn");
    prisma.invitation.findUnique.mockResolvedValue(invitation as any);
    // Serves both the admin check and the premium owner lookup.
    prisma.member.findFirst.mockResolvedValue({
      role: "owner",
      emailAccount: { user: { premium: null } },
    } as any);
    prisma.invitation.deleteMany.mockResolvedValue({ count: 1 });
  });

  afterEach(() => {
    info.mockRestore();
    warn.mockRestore();
  });

  it("logs the cancellation after the delete", async () => {
    await cancelInvitationAction({ invitationId: "invitation-1" });

    const lines = findLines(info, "Invitation cancelled");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("invitation-1");
    expect(lines[0]).toContain("org-1");
    expect(lines[0]).not.toContain("invitee@example.com");
    expect(findLines(warn, "Invitation cancel refused")).toHaveLength(0);
  });

  it.each([
    {
      reason: "not_found",
      arrange: () => prisma.invitation.findUnique.mockResolvedValue(null),
    },
    {
      reason: "not_pending",
      arrange: () =>
        prisma.invitation.findUnique.mockResolvedValue({
          ...invitation,
          status: "accepted",
        } as any),
    },
    {
      reason: "not_admin",
      arrange: () =>
        prisma.member.findFirst.mockResolvedValue({ role: "member" } as any),
    },
    {
      reason: "no_longer_pending",
      arrange: () =>
        prisma.invitation.deleteMany.mockResolvedValue({ count: 0 }),
    },
  ])("logs a $reason refusal", async ({ reason, arrange }) => {
    arrange();

    const result = await cancelInvitationAction({
      invitationId: "invitation-1",
    });

    expect(result?.serverError).toBeTruthy();
    const lines = findLines(warn, "Invitation cancel refused");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(reason);
    expect(lines[0]).not.toContain("invitee@example.com");
    expect(findLines(info, "Invitation cancelled")).toHaveLength(0);
  });
});

function findLines(spy: MockInstance, message: string) {
  return spy.mock.calls
    .map((call) => call.join(" "))
    .filter((line) => line.includes(message));
}
