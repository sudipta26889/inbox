import { NextResponse } from "next/server";
import prisma from "@/utils/prisma";
import { withEmailAccount } from "@/utils/middleware";
import { hasOrganizationAdminRole } from "@/utils/organizations/roles";

export type GetOrganizationMembershipResponse = Awaited<
  ReturnType<typeof getData>
>;

export const GET = withEmailAccount(
  "user/organization-membership",
  async (request) => {
    const { emailAccountId } = request.auth;

    const organizationId =
      new URL(request.url).searchParams.get("organizationId") ?? undefined;

    const result = await getData({ emailAccountId, organizationId });
    return NextResponse.json(result);
  },
);

async function getData({
  emailAccountId,
  organizationId,
}: {
  emailAccountId: string;
  organizationId?: string;
}) {
  const emailAccount = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    select: { email: true, name: true },
  });

  const [hasPendingInvitation, membership, memberships] = await Promise.all([
    emailAccount
      ? prisma.invitation.findFirst({
          where: {
            email: { equals: emailAccount.email, mode: "insensitive" },
            status: "pending",
            expiresAt: { gt: new Date() },
            organization: { members: { none: { emailAccountId } } },
          },
          select: { id: true },
        })
      : null,
    prisma.member.findFirst({
      where: { emailAccountId, organizationId },
      orderBy: { createdAt: "asc" },
      select: {
        role: true,
        organizationId: true,
        allowOrgAdminAnalytics: true,
        organization: {
          select: {
            name: true,
            _count: {
              select: {
                members: true,
                invitations: true,
              },
            },
          },
        },
      },
    }),
    prisma.member.findMany({
      where: { emailAccountId },
      orderBy: { createdAt: "asc" },
      select: {
        role: true,
        organizationId: true,
        organization: { select: { name: true } },
      },
    }),
  ]);

  // Every organization this account can manage, not just the one above.
  const adminOrganizations = memberships
    .filter(({ role }) => hasOrganizationAdminRole(role))
    .map(({ organizationId, organization }) => ({
      id: organizationId,
      name: organization.name,
    }));

  if (!membership) {
    return {
      organizationId: null,
      organizationName: null,
      role: null,
      isOwner: false,
      memberCount: 0,
      pendingInvitationCount: 0,
      allowOrgAdminAnalytics: false,
      hasPendingInvitationToOrg: !!hasPendingInvitation,
      userName: emailAccount?.name ?? null,
      adminOrganizations,
    };
  }

  return {
    organizationId: membership.organizationId,
    organizationName: membership.organization.name,
    role: membership.role,
    isOwner: membership.role === "owner",
    memberCount: membership.organization._count.members,
    pendingInvitationCount: membership.organization._count.invitations,
    allowOrgAdminAnalytics: membership.allowOrgAdminAnalytics,
    hasPendingInvitationToOrg: !!hasPendingInvitation,
    userName: emailAccount?.name ?? null,
    adminOrganizations,
  };
}
