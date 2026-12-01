"use server";

import { after } from "next/server";
import {
  actionClientUser,
  ownerActionClient,
} from "@/utils/actions/safe-action";
import {
  createOrganizationBody,
  inviteMembersBody,
  removeMemberBody,
  updateMemberRoleBody,
  transferOwnershipBody,
  cancelInvitationBody,
  handleInvitationBody,
  updateAnalyticsConsentBody,
  createOrganizationAndInviteBody,
} from "@/utils/actions/organization.validation";
import prisma from "@/utils/prisma";
import { isDuplicateError } from "@/utils/prisma-helpers";
import { captureException, SafeError } from "@/utils/error";
import { getAuthorizedOrganizationAdminMembership } from "@/utils/organizations/access";
import { sendOrganizationInvitation } from "@/utils/organizations/invitations";
import {
  claimPendingPremiumInvite,
  removeFromPendingInvites,
  removeUserFromPremium,
} from "@/utils/premium/seats";
import { env } from "@/env";
import { slugify } from "@/utils/string";
import { posthogCaptureEvent } from "@/utils/posthog";
import { createScopedLogger } from "@/utils/logger";
import { prepareMemberRemovalNotifications } from "@/utils/team-comments/member-removal";
import {
  deleteMemberOrganizationRuleCopies,
  syncOrganizationRulesForNewMember,
} from "@/utils/organizations/rules";

// Doesn't name the invited address: anyone with the link would see it.
const NOT_INVITATION_RECIPIENT_ERROR =
  "This invitation was sent to a mailbox your login doesn't own. Sign in with the login that owns that mailbox, then open the link again.";

export const createOrganizationAction = ownerActionClient
  .metadata({ name: "createOrganization" })
  .inputSchema(createOrganizationBody)
  .action(async ({ ctx: { emailAccountId }, parsedInput: { name, slug } }) => {
    const existingOrganization = await prisma.organization.findUnique({
      where: { slug },
      select: { id: true },
    });

    if (existingOrganization) {
      throw new SafeError(
        "An organization with this slug already exists. Please choose a different slug.",
      );
    }

    const organization = await prisma.organization.create({
      data: { name, slug },
      select: { id: true, name: true, slug: true, createdAt: true },
    });

    await prisma.member.create({
      data: {
        organizationId: organization.id,
        emailAccountId,
        role: "owner",
        allowOrgAdminAnalytics: env.AUTO_ENABLE_ORG_ANALYTICS,
      },
    });

    return organization;
  });

export const inviteMembersAction = actionClientUser
  .metadata({ name: "inviteMembers" })
  .inputSchema(inviteMembersBody)
  .action(
    async ({
      ctx: { userId, logger },
      parsedInput: { invitations, organizationId },
    }) => {
      const inviterMember = await getAuthorizedOrganizationAdminMembership({
        organizationId,
        userId,
        unauthorizedMessage:
          "Only organization owners or admins can invite members.",
      });

      const [inviterEmailAccount, org] = await Promise.all([
        prisma.emailAccount.findUnique({
          where: { id: inviterMember.emailAccountId },
          select: {
            name: true,
            email: true,
            account: { select: { provider: true } },
          },
        }),
        prisma.organization.findUnique({
          where: { id: inviterMember.organizationId },
          select: { name: true },
        }),
      ]);

      if (!inviterEmailAccount) {
        throw new SafeError("Email account not found.");
      }

      const inviterName = inviterEmailAccount.name || inviterEmailAccount.email;
      const organizationName = org?.name || "Your organization";

      const pendingInvitations = await prisma.invitation.findMany({
        where: {
          organizationId: inviterMember.organizationId,
          email: { in: invitations.map((i) => i.email) },
          status: "pending",
        },
        select: { id: true, email: true, expiresAt: true },
      });

      // Expired invitations are hidden from the members list, so they can't be
      // cancelled there. Clear them so the admin can send a fresh one.
      const now = new Date();
      const expiredInvitationIds = pendingInvitations
        .filter((i) => i.expiresAt <= now)
        .map((i) => i.id);
      if (expiredInvitationIds.length) {
        await prisma.invitation.deleteMany({
          where: { id: { in: expiredInvitationIds }, status: "pending" },
        });
      }

      const alreadyInvited = new Set(
        pendingInvitations.filter((i) => i.expiresAt > now).map((i) => i.email),
      );

      const results: { email: string; success: boolean; error?: string }[] = [];
      const seen = new Set<string>();

      for (const { email, role } of invitations) {
        if (seen.has(email)) {
          results.push({ email, success: false, error: "Duplicate email" });
          continue;
        }
        seen.add(email);

        if (role === "owner" && inviterMember.role !== "owner") {
          results.push({
            email,
            success: false,
            error: "Only owners can assign the owner role.",
          });
          continue;
        }

        if (alreadyInvited.has(email)) {
          results.push({ email, success: false, error: "Already invited" });
          continue;
        }

        const invitation = await prisma.invitation.create({
          data: {
            organizationId: inviterMember.organizationId,
            email,
            role,
            status: "pending",
            expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24 * 14), // 14 days
            inviterId: inviterMember.emailAccountId,
          },
          select: { id: true },
        });

        // The send waits for a human approval, so don't hold the request.
        after(() =>
          sendInvitationOrRemove({
            email,
            organizationName,
            inviterName,
            invitationId: invitation.id,
            emailAccountId: inviterMember.emailAccountId,
            provider: inviterEmailAccount.account.provider,
            logger,
          }),
        );
        results.push({ email, success: true });
      }

      return { results };
    },
  );

export const handleInvitationAction = actionClientUser
  .metadata({ name: "handleInvitation" })
  .inputSchema(handleInvitationBody)
  .action(async ({ ctx: { userId }, parsedInput: { invitationId } }) => {
    const invitation = await prisma.invitation.findUnique({
      where: { id: invitationId },
    });

    if (!invitation) {
      throw new SafeError("Invitation not found", 404);
    }

    assertInvitationCanBeAccepted(invitation);

    const emailAccount = await prisma.emailAccount.findFirst({
      where: {
        user: { id: userId },
        email: { equals: invitation.email.trim(), mode: "insensitive" },
      },
      select: { id: true },
    });

    if (!emailAccount) {
      throw new SafeError(NOT_INVITATION_RECIPIENT_ERROR, 400);
    }

    const emailAccountId = emailAccount.id;

    await acceptInvitation({ emailAccountId, invitationId });

    after(() =>
      posthogCaptureEvent(
        invitation.email,
        "organization_invitation_accepted",
        {
          organizationId: invitation.organizationId,
          role: invitation.role,
          inviterId: invitation.inviterId,
        },
      ),
    );

    return { organizationId: invitation.organizationId };
  });

async function getInvitation({
  emailAccountId,
  invitationId,
}: {
  emailAccountId: string;
  invitationId: string;
}): Promise<{
  id: string;
  organizationId: string;
  email: string;
  role: string | null;
  status: string;
  expiresAt: Date;
  inviterId: string;
}> {
  const invitation = await prisma.invitation.findUnique({
    where: { id: invitationId },
  });

  if (!invitation) {
    throw new SafeError("Invitation not found", 404);
  }

  assertInvitationCanBeAccepted(invitation);

  const email = invitation.email.trim();

  const hasMatchingEmail = await prisma.emailAccount.findFirst({
    where: {
      id: emailAccountId,
      email: { equals: email, mode: "insensitive" },
    },
    select: { id: true },
  });

  if (!hasMatchingEmail) {
    throw new SafeError(NOT_INVITATION_RECIPIENT_ERROR, 400);
  }

  return invitation;
}

async function acceptInvitation({
  emailAccountId,
  invitationId,
}: {
  emailAccountId: string;
  invitationId: string;
}): Promise<{ organizationId: string; memberId: string }> {
  const invitation = await getInvitation({ emailAccountId, invitationId });

  const findMembership = () =>
    prisma.member.findUnique({
      where: {
        organizationId_emailAccountId: {
          organizationId: invitation.organizationId,
          emailAccountId,
        },
      },
      select: { id: true },
    });
  const markAccepted = () =>
    prisma.invitation.update({
      where: { id: invitationId },
      data: { status: "accepted" },
    });
  // An existing member keeps their role: accepting must not silently promote.
  const acceptAsExistingMember = async (memberId: string) => {
    await markAccepted();
    return { organizationId: invitation.organizationId, memberId };
  };

  const existingMembership = await findMembership();
  if (existingMembership) {
    return acceptAsExistingMember(existingMembership.id);
  }

  let createdMember: { id: string };
  try {
    createdMember = await prisma.member.create({
      data: {
        emailAccountId,
        organizationId: invitation.organizationId,
        role: invitation.role ?? "member",
        allowOrgAdminAnalytics: env.AUTO_ENABLE_ORG_ANALYTICS,
      },
      select: { id: true },
    });
  } catch (error) {
    if (!isDuplicateError(error, ["organizationId", "emailAccountId"])) {
      throw error;
    }
    // A concurrent accept created it first, and handles the follow-up work.
    const concurrentMembership = await findMembership();
    if (!concurrentMembership) throw error;
    return acceptAsExistingMember(concurrentMembership.id);
  }

  await markAccepted();

  // A sync failure must not block joining the organization, but it is surfaced
  // (logged + captured) so the team can recover the member's missing rule copies.
  const syncLogger = createScopedLogger("organizations/rules").with({
    emailAccountId,
    organizationId: invitation.organizationId,
  });
  try {
    await syncOrganizationRulesForNewMember({
      organizationId: invitation.organizationId,
      emailAccountId,
      logger: syncLogger,
    });
  } catch (error) {
    syncLogger.error("Failed to materialize org rules for new member", {
      error,
    });
    captureException(error, {
      emailAccountId,
      extra: {
        organizationId: invitation.organizationId,
        context: "syncOrganizationRulesForNewMember",
      },
    });
  }

  const premium = await getOrganizationPremium(invitation.organizationId);
  if (premium) {
    const emailAccount = await getUserFromEmailAccount(emailAccountId);
    // A user has a single premium: never move them off another one.
    const currentPremiumId = emailAccount?.user.premiumId;
    if (
      emailAccount?.user &&
      (!currentPremiumId || currentPremiumId === premium.id)
    ) {
      await claimPendingPremiumInvite({
        premiumId: premium.id,
        visitorId: emailAccount.user.id,
        email: emailAccount.email,
      });
    }
  }

  return {
    organizationId: invitation.organizationId,
    memberId: createdMember.id,
  };
}

export const removeMemberAction = actionClientUser
  .metadata({ name: "removeMember" })
  .inputSchema(removeMemberBody)
  .action(async ({ ctx: { userId, logger }, parsedInput: { memberId } }) => {
    const { targetMember } = await authorizeMemberManagement({
      memberId,
      userId,
      action: "remove",
    });

    if (targetMember.role === "owner") {
      const ownerCount = await prisma.member.count({
        where: { organizationId: targetMember.organizationId, role: "owner" },
      });
      if (ownerCount === 1) {
        throw new SafeError(
          "Cannot remove the last remaining owner from the organization.",
        );
      }
    }

    const premium = await getOrganizationPremium(targetMember.organizationId);
    if (premium) {
      const emailAccount = await getUserFromEmailAccount(
        targetMember.emailAccountId,
      );
      if (
        emailAccount?.user.premiumId === premium.id &&
        !(await hasOtherMembershipOnPremium({
          memberId,
          userId: emailAccount.user.id,
          premiumId: premium.id,
        }))
      ) {
        await removeUserFromPremium({
          premiumId: premium.id,
          visitorId: emailAccount.user.id,
        });
      }
    }

    await deleteMemberOrganizationRuleCopies({
      emailAccountId: targetMember.emailAccountId,
      organizationId: targetMember.organizationId,
    });

    const notifyConversations = await prepareMemberRemovalNotifications(
      { id: memberId },
      logger,
    );
    await prisma.member.delete({ where: { id: memberId } });
    await notifyConversations();
  });

export const updateMemberRoleAction = actionClientUser
  .metadata({ name: "updateMemberRole" })
  .inputSchema(updateMemberRoleBody)
  .action(async ({ ctx: { userId }, parsedInput: { memberId, role } }) => {
    const { targetMember } = await authorizeMemberManagement({
      memberId,
      userId,
      action: "updateRole",
    });

    if (targetMember.role === role) {
      return { id: targetMember.id, role: targetMember.role };
    }

    return prisma.member.update({
      where: { id: memberId },
      data: { role },
      select: { id: true, role: true },
    });
  });

export const transferOwnershipAction = actionClientUser
  .metadata({ name: "transferOwnership" })
  .inputSchema(transferOwnershipBody)
  .action(
    async ({ ctx: { userId }, parsedInput: { organizationId, memberId } }) => {
      const targetMember = await prisma.member.findUnique({
        where: { id: memberId },
        select: {
          id: true,
          emailAccountId: true,
          organizationId: true,
          role: true,
        },
      });

      if (!targetMember || targetMember.organizationId !== organizationId) {
        throw new SafeError("Member not found.");
      }

      const callerMembership = await prisma.member.findFirst({
        where: {
          organizationId,
          role: "owner",
          emailAccount: { userId },
        },
        select: { id: true, emailAccountId: true },
      });

      if (!callerMembership) {
        throw new SafeError("Only organization owners can transfer ownership.");
      }

      if (targetMember.emailAccountId === callerMembership.emailAccountId) {
        throw new SafeError("You already own this organization.");
      }

      if (targetMember.role === "owner") {
        return { id: targetMember.id, role: targetMember.role };
      }

      await prisma.$transaction([
        prisma.member.update({
          where: { id: targetMember.id },
          data: { role: "owner" },
        }),
        prisma.member.update({
          where: { id: callerMembership.id },
          data: { role: "admin" },
        }),
      ]);

      return { id: targetMember.id, role: "owner" };
    },
  );

export const cancelInvitationAction = actionClientUser
  .metadata({ name: "cancelInvitation" })
  .inputSchema(cancelInvitationBody)
  .action(
    async ({ ctx: { userId, logger }, parsedInput: { invitationId } }) => {
      const logRefusal = (reason: string) =>
        logger.warn("Invitation cancel refused", { invitationId, reason });

      const invitation = await prisma.invitation.findUnique({
        where: { id: invitationId },
        select: {
          id: true,
          organizationId: true,
          status: true,
          email: true,
        },
      });

      if (!invitation) {
        logRefusal("not_found");
        throw new SafeError("Invitation not found.");
      }

      if (invitation.status !== "pending") {
        logRefusal("not_pending");
        throw new SafeError("Only pending invitations can be cancelled.");
      }

      await getAuthorizedOrganizationAdminMembership({
        organizationId: invitation.organizationId,
        userId,
        unauthorizedMessage:
          "Only organization owners or admins can cancel invitations.",
      }).catch((error) => {
        // Anything else is a failure, not a refusal.
        if (error instanceof SafeError) logRefusal("not_admin");
        throw error;
      });

      // Remove from premium pending invites
      const premium = await getOrganizationPremium(invitation.organizationId);
      if (premium) {
        await removeFromPendingInvites({
          email: invitation.email,
          premiumId: premium.id,
        });
      }

      const result = await prisma.invitation.deleteMany({
        where: { id: invitationId, status: "pending" },
      });
      if (result.count === 0) {
        logRefusal("no_longer_pending");
        throw new SafeError("Invitation no longer pending.");
      }

      logger.info("Invitation cancelled", {
        invitationId,
        organizationId: invitation.organizationId,
      });
    },
  );

async function getOrganizationPremium(organizationId: string) {
  if (env.NEXT_PUBLIC_BYPASS_PREMIUM_CHECKS) return;
  const owner = await prisma.member.findFirst({
    where: { organizationId, role: "owner" },
    select: {
      emailAccount: {
        select: {
          user: {
            select: {
              premium: {
                select: {
                  id: true,
                  pendingInvites: true,
                },
              },
            },
          },
        },
      },
    },
  });
  return owner?.emailAccount.user.premium;
}

async function hasOtherMembershipOnPremium({
  memberId,
  userId,
  premiumId,
}: {
  memberId: string;
  userId: string;
  premiumId: string;
}) {
  const membership = await prisma.member.findFirst({
    where: {
      id: { not: memberId },
      emailAccount: { userId },
      organization: {
        members: {
          some: { role: "owner", emailAccount: { user: { premiumId } } },
        },
      },
    },
    select: { id: true },
  });
  return !!membership;
}

async function getUserFromEmailAccount(emailAccountId: string) {
  const emailAccount = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    select: { email: true, user: { select: { id: true, premiumId: true } } },
  });
  return emailAccount;
}

export const updateAnalyticsConsentAction = ownerActionClient
  .metadata({ name: "updateAnalyticsConsent" })
  .inputSchema(updateAnalyticsConsentBody)
  .action(
    async ({
      ctx: { emailAccountId },
      parsedInput: { organizationId, allowOrgAdminAnalytics },
    }) => {
      const member = await prisma.member.findUnique({
        where: {
          organizationId_emailAccountId: { organizationId, emailAccountId },
        },
        select: { id: true },
      });

      if (!member) {
        throw new SafeError("You are not a member of this organization");
      }

      await prisma.member.update({
        where: { id: member.id },
        data: { allowOrgAdminAnalytics },
      });

      return { success: true };
    },
  );

export const createOrganizationAndInviteAction = ownerActionClient
  .metadata({ name: "createOrganizationAndInvite" })
  .inputSchema(createOrganizationAndInviteBody)
  .action(
    async ({
      ctx: { emailAccountId, logger },
      parsedInput: { emails, userName },
    }) => {
      const emailAccount = await prisma.emailAccount.findUnique({
        where: { id: emailAccountId },
        select: {
          id: true,
          email: true,
          name: true,
          account: { select: { provider: true } },
        },
      });

      if (!emailAccount) {
        throw new SafeError("Email account not found");
      }

      const firstName = (userName ?? emailAccount.name)?.split(" ")[0] || "My";
      const orgName = `${firstName}'s Organization`;
      const baseSlug = slugify(orgName);
      const slug = await generateUniqueSlug(baseSlug);

      const organization = await prisma.organization.create({
        data: { name: orgName, slug },
      });

      await prisma.member.create({
        data: {
          organizationId: organization.id,
          emailAccountId,
          role: "owner",
          allowOrgAdminAnalytics: env.AUTO_ENABLE_ORG_ANALYTICS,
        },
      });

      const inviterName = emailAccount.name || emailAccount.email;
      const results: { email: string; success: boolean; error?: string }[] = [];

      for (const email of emails) {
        const existing = await prisma.invitation.findFirst({
          where: {
            organizationId: organization.id,
            email,
            status: "pending",
          },
        });

        if (existing) {
          results.push({ email, success: false, error: "Already invited" });
          continue;
        }

        const invitation = await prisma.invitation.create({
          data: {
            organizationId: organization.id,
            email,
            role: "member",
            status: "pending",
            expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24 * 14),
            inviterId: emailAccountId,
          },
        });

        after(() =>
          sendInvitationOrRemove({
            email,
            organizationName: orgName,
            inviterName,
            invitationId: invitation.id,
            emailAccountId,
            provider: emailAccount.account.provider,
            logger,
          }),
        );
        results.push({ email, success: true });
      }

      return { organizationId: organization.id, results };
    },
  );

// Removes an invitation that never went out, so the admin can invite again.
async function sendInvitationOrRemove(
  invitation: Parameters<typeof sendOrganizationInvitation>[0],
) {
  try {
    await sendOrganizationInvitation(invitation);
  } catch (error) {
    const { invitationId, logger } = invitation;
    logger.error("Failed to send organization invitation, removing it", {
      invitationId,
      error,
    });
    await prisma.invitation.deleteMany({
      where: { id: invitationId, status: "pending" },
    });
  }
}

function getRandomId(): string {
  return Math.random().toString(36).slice(2, 8);
}

async function generateUniqueSlug(baseSlug: string): Promise<string> {
  const maxAttempts = 3;
  let randomSuffix = "";
  let attempts = 0;

  let existingOrg = await prisma.organization.findUnique({
    where: { slug: baseSlug + randomSuffix },
  });

  while (existingOrg && attempts < maxAttempts) {
    randomSuffix = `-${getRandomId()}`;
    existingOrg = await prisma.organization.findUnique({
      where: { slug: baseSlug + randomSuffix },
    });
    attempts++;
  }

  if (existingOrg) {
    throw new Error("Failed to generate unique organization slug");
  }

  return baseSlug + randomSuffix;
}

async function authorizeMemberManagement({
  memberId,
  userId,
  action,
}: {
  memberId: string;
  userId: string;
  action: MemberManagementAction;
}) {
  const targetMember = await prisma.member.findUnique({
    where: { id: memberId },
    select: {
      id: true,
      emailAccountId: true,
      organizationId: true,
      role: true,
    },
  });

  if (!targetMember) {
    throw new SafeError("Member not found.");
  }

  const callerMembership = await getAuthorizedOrganizationAdminMembership({
    organizationId: targetMember.organizationId,
    userId,
    unauthorizedMessage: memberManagementUnauthorizedMessages[action],
  });

  if (targetMember.emailAccountId === callerMembership.emailAccountId) {
    throw new SafeError(memberManagementSelfActionMessages[action]);
  }

  if (targetMember.role === "owner") {
    if (action === "updateRole") {
      throw new SafeError("Organization owners cannot be reassigned.");
    }

    if (callerMembership.role !== "owner") {
      throw new SafeError("Only owners can remove other owners.");
    }
  }

  return { targetMember, callerMembership };
}

type MemberManagementAction = "remove" | "updateRole";

const memberManagementUnauthorizedMessages: Record<
  MemberManagementAction,
  string
> = {
  remove: "Only organization owners or admins can remove members.",
  updateRole: "Only organization owners or admins can update member roles.",
};

const memberManagementSelfActionMessages: Record<
  MemberManagementAction,
  string
> = {
  remove: "You cannot remove yourself from the organization.",
  updateRole: "You cannot change your own role.",
};

function assertInvitationCanBeAccepted(invitation: {
  status: string;
  expiresAt: Date;
}) {
  if (invitation.status !== "pending") {
    throw new SafeError("This invitation is no longer valid.", 400);
  }

  if (invitation.expiresAt < new Date()) {
    throw new SafeError(
      "This invitation has expired. Ask your organization admin to send a new one.",
      400,
    );
  }
}
