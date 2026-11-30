import {
  getInvitationSubject,
  renderInvitationEmail,
  sendInvitationEmail,
} from "@inboxzero/transactional-email";
import { generateSecureToken } from "@/utils/api-key";
import { sendNotificationEmail } from "@/utils/email/send-notification-email";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { env } from "@/env";

export async function sendOrganizationInvitation({
  email,
  organizationName,
  inviterName,
  invitationId,
  emailAccountId,
  provider,
  logger,
}: {
  email: string;
  organizationName: string;
  inviterName: string;
  invitationId: string;
  /** The inviter's mailbox, used when Resend can't send. */
  emailAccountId: string;
  provider: string;
  logger: Logger;
}) {
  const emailProps = {
    baseUrl: env.NEXT_PUBLIC_BASE_URL,
    organizationName,
    inviterName,
    invitationId,
  };

  await sendNotificationEmail({
    emailAccountId,
    userEmail: email,
    provider,
    subject: getInvitationSubject(organizationName),
    sendViaResend: () =>
      sendInvitationEmail({
        from: env.RESEND_FROM_EMAIL,
        to: email,
        emailProps: {
          ...emailProps,
          unsubscribeToken: generateSecureToken(),
        },
      }),
    // The token must not change between attempts: the approval is keyed on the
    // content, so a random one would raise a second card on retry.
    renderHtml: () =>
      renderInvitationEmail({
        ...emailProps,
        unsubscribeToken: invitationId,
      }),
    logger,
    operationId: `organization-invitation:${invitationId}`,
    beforeSend: () => assertInvitationStillOpen(invitationId),
  });
}

// The approval can take a while; a cancelled invitation's link would be dead.
async function assertInvitationStillOpen(invitationId: string) {
  const invitation = await prisma.invitation.findUnique({
    where: { id: invitationId },
    select: { status: true, expiresAt: true },
  });
  if (invitation?.status !== "pending" || invitation.expiresAt <= new Date()) {
    throw new Error("Invitation is no longer open, not sending it");
  }
}
