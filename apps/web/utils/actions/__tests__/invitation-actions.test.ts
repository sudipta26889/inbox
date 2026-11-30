import { beforeEach, describe, expect, it, vi } from "vitest";
import { after } from "next/server";
import prisma from "@/utils/__mocks__/prisma";
import { Prisma } from "@/generated/prisma/client";
import { SendNotApprovedError } from "@/utils/mail/send-approval";
import {
  createOrganizationAndInviteAction,
  handleInvitationAction,
  inviteMembersAction,
} from "@/utils/actions/organization";

const { mockEnv, mockSendOrganizationInvitation } = vi.hoisted(() => ({
  mockEnv: {
    AUTO_ENABLE_ORG_ANALYTICS: false,
  },
  mockSendOrganizationInvitation: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("next/server", async (importActual) => ({
  ...(await importActual<typeof import("next/server")>()),
  after: vi.fn(),
}));
vi.mock("@/utils/auth", () => ({
  auth: vi.fn(async () => ({ user: { id: "u1", email: "test@test.com" } })),
}));
vi.mock("@/utils/organizations/invitations", () => ({
  sendOrganizationInvitation: mockSendOrganizationInvitation,
}));
vi.mock("@/env", async () => {
  const actual = await vi.importActual<typeof import("@/env")>("@/env");

  return {
    ...actual,
    env: {
      ...actual.env,
      get AUTO_ENABLE_ORG_ANALYTICS() {
        return mockEnv.AUTO_ENABLE_ORG_ANALYTICS;
      },
    },
  };
});

describe("createInvitationAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEnv.AUTO_ENABLE_ORG_ANALYTICS = false;
    mockSendOrganizationInvitation.mockResolvedValue(undefined);
    vi.mocked(after).mockImplementation((task: any) => {
      task();
    });
    (prisma.emailAccount.findUnique as any).mockResolvedValue({
      email: "test@test.com",
      account: { userId: "u1", provider: "google" },
    });
  });

  it("invites members using emailAccountId as inviterId and returns per-row results", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      id: "ea_inviter",
      email: "inviter@test.com",
      name: "Inviter",
      account: { userId: "u1", provider: "google" },
    } as any);
    prisma.member.findFirst.mockResolvedValueOnce({
      organizationId: "org_1",
      emailAccountId: "ea_inviter",
      role: "owner",
    } as any); // caller membership
    prisma.invitation.findMany.mockResolvedValue([] as any); // no existing
    prisma.invitation.create
      .mockResolvedValueOnce({ id: "inv_1" } as any)
      .mockResolvedValueOnce({ id: "inv_2" } as any);
    prisma.organization.findUnique.mockResolvedValue({ name: "Acme" } as any);

    const res = await inviteMembersAction({
      organizationId: "org_1",
      invitations: [
        { email: "user@test.com", role: "member" },
        { email: "second@test.com", role: "admin" },
      ],
    });

    expect(prisma.invitation.create).toHaveBeenCalledTimes(2);
    expect(prisma.invitation.create).toHaveBeenNthCalledWith(1, {
      data: expect.objectContaining({
        email: "user@test.com",
        role: "member",
        organizationId: "org_1",
        inviterId: "ea_inviter",
      }),
      select: { id: true },
    });
    expect(prisma.invitation.create).toHaveBeenNthCalledWith(2, {
      data: expect.objectContaining({
        email: "second@test.com",
        role: "admin",
        organizationId: "org_1",
      }),
      select: { id: true },
    });
    expect(res?.data).toEqual({
      results: [
        { email: "user@test.com", success: true },
        { email: "second@test.com", success: true },
      ],
    });
  });

  it("rejects invitations from organization members without admin access", async () => {
    prisma.member.findFirst.mockResolvedValueOnce({
      organizationId: "org_1",
      emailAccountId: "ea_inviter",
      role: "member",
    } as any);

    const res = await inviteMembersAction({
      organizationId: "org_1",
      invitations: [{ email: "user@test.com", role: "member" }],
    });

    expect(res?.serverError).toBe(
      "Only organization owners or admins can invite members.",
    );
    expect(prisma.invitation.create).not.toHaveBeenCalled();
    expect(mockSendOrganizationInvitation).not.toHaveBeenCalled();
  });

  it("returns before the send runs, and sends from the inviter's mailbox", async () => {
    mockInviter();
    prisma.invitation.create.mockResolvedValueOnce({ id: "inv_1" } as any);
    const tasks: (() => Promise<unknown>)[] = [];
    vi.mocked(after).mockImplementation((task: any) => {
      tasks.push(task);
    });

    const res = await inviteMembersAction({
      organizationId: "org_1",
      invitations: [{ email: "user@test.com", role: "member" }],
    });

    expect(res?.data).toEqual({
      results: [{ email: "user@test.com", success: true }],
    });
    expect(mockSendOrganizationInvitation).not.toHaveBeenCalled();

    await Promise.all(tasks.map((task) => task()));

    expect(mockSendOrganizationInvitation).toHaveBeenCalledWith(
      expect.objectContaining({
        email: "user@test.com",
        invitationId: "inv_1",
        inviterName: "Inviter",
        organizationName: "Acme",
        emailAccountId: "ea_inviter",
        provider: "google",
      }),
    );
    expect(prisma.invitation.deleteMany).not.toHaveBeenCalled();
  });

  it.each([
    ["fails", new Error("email provider unavailable")],
    ["is rejected", new SendNotApprovedError("denied", "REJECTED")],
  ])("deletes only that pending invitation when the send %s", async (_, error) => {
    mockInviter();
    prisma.invitation.create
      .mockResolvedValueOnce({ id: "inv_failed" } as any)
      .mockResolvedValueOnce({ id: "inv_success" } as any);
    mockSendOrganizationInvitation.mockRejectedValueOnce(error);
    const tasks: Promise<unknown>[] = [];
    vi.mocked(after).mockImplementation((task: any) => {
      tasks.push(task());
    });

    await inviteMembersAction({
      organizationId: "org_1",
      invitations: [
        { email: "failed@test.com", role: "member" },
        { email: "success@test.com", role: "admin" },
      ],
    });
    await Promise.all(tasks);

    expect(prisma.invitation.deleteMany).toHaveBeenCalledTimes(1);
    expect(prisma.invitation.deleteMany).toHaveBeenCalledWith({
      where: { id: "inv_failed", status: "pending" },
    });
  });

  it("sends after the response when creating an organization with invites", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      id: "ea_inviter",
      email: "inviter@test.com",
      name: "Inviter",
      account: { userId: "u1", provider: "google" },
    } as any);
    prisma.organization.findUnique.mockResolvedValue(null);
    prisma.organization.create.mockResolvedValue({ id: "org_new" } as any);
    prisma.invitation.findFirst.mockResolvedValue(null);
    prisma.invitation.create.mockResolvedValueOnce({ id: "inv_1" } as any);
    mockSendOrganizationInvitation.mockRejectedValue(new Error("unavailable"));
    const tasks: (() => Promise<unknown>)[] = [];
    vi.mocked(after).mockImplementation((task: any) => {
      tasks.push(task);
    });

    const res = await createOrganizationAndInviteAction("ea_inviter", {
      emails: ["user@test.com"],
    });

    expect(res?.data).toEqual({
      organizationId: "org_new",
      results: [{ email: "user@test.com", success: true }],
    });
    expect(mockSendOrganizationInvitation).not.toHaveBeenCalled();

    await Promise.all(tasks.map((task) => task()));

    expect(mockSendOrganizationInvitation).toHaveBeenCalledWith(
      expect.objectContaining({
        invitationId: "inv_1",
        emailAccountId: "ea_inviter",
        provider: "google",
      }),
    );
    expect(prisma.invitation.deleteMany).toHaveBeenCalledWith({
      where: { id: "inv_1", status: "pending" },
    });
  });

  it("rejects duplicate emails in the same request without creating a second invitation", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      id: "ea_inviter",
      email: "inviter@test.com",
      name: "Inviter",
      account: { userId: "u1", provider: "google" },
    } as any);
    prisma.member.findFirst.mockResolvedValueOnce({
      organizationId: "org_1",
      emailAccountId: "ea_inviter",
      role: "owner",
    } as any);
    prisma.invitation.findMany.mockResolvedValue([] as any);
    prisma.invitation.create.mockResolvedValueOnce({ id: "inv_1" } as any);
    prisma.organization.findUnique.mockResolvedValue({ name: "Acme" } as any);

    const res = await inviteMembersAction({
      organizationId: "org_1",
      invitations: [
        { email: "Fresh@Test.com", role: "member" },
        { email: "fresh@test.com", role: "admin" },
      ],
    });

    expect(prisma.invitation.create).toHaveBeenCalledTimes(1);
    expect(prisma.invitation.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        email: "fresh@test.com",
        role: "member",
      }),
      select: { id: true },
    });
    expect(mockSendOrganizationInvitation).toHaveBeenCalledTimes(1);
    expect(res?.data).toEqual({
      results: [
        { email: "fresh@test.com", success: true },
        {
          email: "fresh@test.com",
          success: false,
          error: "Duplicate email",
        },
      ],
    });
  });

  it("flags already-invited emails without creating duplicates", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      id: "ea_inviter",
      email: "inviter@test.com",
      name: "Inviter",
      account: { userId: "u1", provider: "google" },
    } as any);
    prisma.member.findFirst.mockResolvedValueOnce({
      organizationId: "org_1",
      emailAccountId: "ea_inviter",
      role: "admin",
    } as any);
    prisma.invitation.findMany.mockResolvedValue([
      {
        id: "inv_existing",
        email: "existing@test.com",
        expiresAt: new Date(Date.now() + 1000 * 60 * 60),
      },
    ] as any);
    prisma.invitation.create.mockResolvedValueOnce({ id: "inv_2" } as any);
    prisma.organization.findUnique.mockResolvedValue({ name: "Acme" } as any);

    const res = await inviteMembersAction({
      organizationId: "org_1",
      invitations: [
        { email: "existing@test.com", role: "member" },
        { email: "fresh@test.com", role: "member" },
      ],
    });

    expect(prisma.invitation.create).toHaveBeenCalledTimes(1);
    expect(res?.data).toEqual({
      results: [
        {
          email: "existing@test.com",
          success: false,
          error: "Already invited",
        },
        { email: "fresh@test.com", success: true },
      ],
    });
  });

  it("replaces an expired pending invitation instead of reporting it as already invited", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      id: "ea_inviter",
      email: "inviter@test.com",
      name: "Inviter",
      account: { userId: "u1", provider: "google" },
    } as any);
    prisma.member.findFirst.mockResolvedValueOnce({
      organizationId: "org_1",
      emailAccountId: "ea_inviter",
      role: "owner",
    } as any);
    prisma.invitation.findMany.mockResolvedValue([
      {
        id: "inv_expired",
        email: "expired@test.com",
        expiresAt: new Date(Date.now() - 1000 * 60 * 60),
      },
    ] as any);
    prisma.invitation.create.mockResolvedValueOnce({ id: "inv_new" } as any);
    prisma.organization.findUnique.mockResolvedValue({ name: "Acme" } as any);

    const res = await inviteMembersAction({
      organizationId: "org_1",
      invitations: [{ email: "expired@test.com", role: "admin" }],
    });

    expect(prisma.invitation.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["inv_expired"] }, status: "pending" },
    });
    expect(prisma.invitation.create).toHaveBeenCalledTimes(1);
    expect(mockSendOrganizationInvitation).toHaveBeenCalledWith(
      expect.objectContaining({
        email: "expired@test.com",
        invitationId: "inv_new",
      }),
    );
    expect(res?.data).toEqual({
      results: [{ email: "expired@test.com", success: true }],
    });
  });

  it("tells the recipient when their invitation has expired", async () => {
    prisma.invitation.findUnique.mockResolvedValue({
      id: "inv_1",
      organizationId: "org_1",
      email: "user@test.com",
      role: "member",
      status: "pending",
      expiresAt: new Date(Date.now() - 1000 * 60 * 60),
    } as any);

    const res = await handleInvitationAction({ invitationId: "inv_1" } as any);

    expect(prisma.member.create).not.toHaveBeenCalled();
    expect(res?.serverError).toBe(
      "This invitation has expired. Ask your organization admin to send a new one.",
    );
  });

  it("blocks non-owners from assigning the owner role", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      id: "ea_inviter",
      email: "inviter@test.com",
      name: "Inviter",
      account: { userId: "u1", provider: "google" },
    } as any);
    prisma.member.findFirst.mockResolvedValueOnce({
      organizationId: "org_1",
      emailAccountId: "ea_inviter",
      role: "admin",
    } as any);
    prisma.invitation.findMany.mockResolvedValue([] as any);
    prisma.organization.findUnique.mockResolvedValue({ name: "Acme" } as any);

    const res = await inviteMembersAction({
      organizationId: "org_1",
      invitations: [{ email: "boss@test.com", role: "owner" }],
    });

    expect(prisma.invitation.create).not.toHaveBeenCalled();
    expect(res?.data?.results[0]).toMatchObject({
      email: "boss@test.com",
      success: false,
    });
  });

  it("accepts invitation and creates member for recipient emailAccountId", async () => {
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
    prisma.invitation.update.mockResolvedValue({
      id: "inv_1",
      status: "accepted",
    } as any);

    const res = await handleInvitationAction({ invitationId: "inv_1" } as any);

    expect(prisma.member.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        emailAccountId: "ea_user",
        organizationId: "org_1",
        allowOrgAdminAnalytics: false,
      }),
      select: { id: true },
    });
    expect(res?.data).toMatchObject({
      organizationId: "org_1",
    });
  });

  it("lets an account join two organizations", async () => {
    const members = mockInvitationsAndMembers({
      inv_1: "org_1",
      inv_2: "org_2",
    });

    const first = await handleInvitationAction({ invitationId: "inv_1" });
    const second = await handleInvitationAction({ invitationId: "inv_2" });

    expect(first?.data).toEqual({ organizationId: "org_1" });
    expect(second?.data).toEqual({ organizationId: "org_2" });
    expect(members).toEqual([
      expect.objectContaining({
        organizationId: "org_1",
        emailAccountId: "ea_user",
      }),
      expect.objectContaining({
        organizationId: "org_2",
        emailAccountId: "ea_user",
      }),
    ]);
  });

  it("does not create a second membership when an invitation is accepted twice", async () => {
    const members = mockInvitationsAndMembers({ inv_1: "org_1" });

    await handleInvitationAction({ invitationId: "inv_1" });
    const again = await handleInvitationAction({ invitationId: "inv_1" });

    expect(again?.data).toEqual({ organizationId: "org_1" });
    expect(members).toHaveLength(1);
  });

  it("keeps the existing role when a member accepts an invitation with a higher one", async () => {
    mockInvitationsAndMembers({ inv_1: "org_1" }, "owner");
    prisma.member.findUnique.mockResolvedValue({ id: "mem_1" } as any);

    const res = await handleInvitationAction({ invitationId: "inv_1" });

    expect(res?.data).toEqual({ organizationId: "org_1" });
    expect(prisma.member.create).not.toHaveBeenCalled();
    expect(prisma.member.update).not.toHaveBeenCalled();
    expect(prisma.invitation.update).toHaveBeenCalledWith({
      where: { id: "inv_1" },
      data: { status: "accepted" },
    });
  });

  it("accepts the invitation when a concurrent accept created the membership first", async () => {
    mockInvitationsAndMembers({ inv_1: "org_1" });
    prisma.member.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ id: "mem_1" } as any);
    prisma.member.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "7",
        meta: { target: ["organizationId", "emailAccountId"] },
      }),
    );

    const res = await handleInvitationAction({ invitationId: "inv_1" });

    expect(res?.data).toEqual({ organizationId: "org_1" });
    expect(prisma.invitation.update).toHaveBeenCalledWith({
      where: { id: "inv_1" },
      data: { status: "accepted" },
    });
  });
});

function mockInviter() {
  prisma.emailAccount.findUnique.mockResolvedValue({
    id: "ea_inviter",
    email: "inviter@test.com",
    name: "Inviter",
    account: { userId: "u1", provider: "google" },
  } as any);
  prisma.member.findFirst.mockResolvedValueOnce({
    organizationId: "org_1",
    emailAccountId: "ea_inviter",
    role: "owner",
  } as any);
  prisma.invitation.findMany.mockResolvedValue([] as any);
  prisma.organization.findUnique.mockResolvedValue({ name: "Acme" } as any);
}

// Invitations stay "pending" so a repeat accept reaches the membership lookup.
function mockInvitationsAndMembers(
  invitations: Record<string, string>,
  role = "member",
) {
  const members: { organizationId: string; emailAccountId: string }[] = [];

  prisma.invitation.findUnique.mockImplementation((async ({ where }: any) => ({
    id: where.id,
    organizationId: invitations[where.id],
    email: "user@test.com",
    role,
    status: "pending",
    expiresAt: new Date(Date.now() + 1000 * 60 * 60),
    inviterId: "ea_inviter",
  })) as any);
  prisma.emailAccount.findFirst.mockResolvedValue({ id: "ea_user" } as any);
  prisma.member.findUnique.mockImplementation((async ({ where }: any) => {
    const key = where.organizationId_emailAccountId;
    const found = members.find(
      (member) =>
        member.organizationId === key.organizationId &&
        member.emailAccountId === key.emailAccountId,
    );
    return found ? { id: `mem_${found.organizationId}` } : null;
  }) as any);
  prisma.member.create.mockImplementation((async ({ data }: any) => {
    members.push(data);
    return { id: `mem_${data.organizationId}` };
  }) as any);
  prisma.organizationRule.findMany.mockResolvedValue([]);

  return members;
}
