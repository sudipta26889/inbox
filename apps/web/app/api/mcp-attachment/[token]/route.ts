import { NextResponse } from "next/server";
import prisma from "@/utils/prisma";
import { accessibleEmailAccountWhere } from "@/utils/email-account-access";
import { getGmailClientForEmail } from "@/utils/email-account-client";
import { isGoogleProvider } from "@/utils/email/provider-types";
import { createScopedLogger } from "@/utils/logger";
import {
  assertAttachmentSize,
  AttachmentTooLargeError,
  downloadGmailAttachment,
} from "@/utils/mcp-server/tools/gmail-attachments";
import { withError } from "@/utils/middleware";
import { readAttachmentLink } from "@/utils/redis/attachment-link";

export const runtime = "nodejs";

// Not request.logger: it carries the URL, and the URL carries the token.
const logger = createScopedLogger("mcp-attachment");

// Public on purpose: the unguessable token in the URL is the credential.
export const GET = withError("mcp-attachment", async (_request, { params }) => {
  const { token } = await params;

  // Errors are handled here because withError would log the URL.
  try {
    // Unknown, expired and revoked links all look the same.
    const link = await readAttachmentLink(token);
    if (!link) return emptyResponse(404);
    const { userId, emailAccountId, messageId } = link;

    // Access may have been removed since the link was made.
    const emailAccount = await prisma.emailAccount.findFirst({
      where: { id: emailAccountId, ...accessibleEmailAccountWhere(userId) },
      select: { account: { select: { provider: true } } },
    });
    if (!isGoogleProvider(emailAccount?.account?.provider)) {
      return emptyResponse(404);
    }

    const gmail = await getGmailClientForEmail({ emailAccountId, logger });
    const buffer = await downloadGmailAttachment(
      messageId,
      link.attachmentId,
      gmail,
      logger,
    );
    assertAttachmentSize(buffer.length);

    logger.info("MCP attachment link download", {
      userId,
      emailAccountId,
      messageId,
      size: buffer.length,
    });

    return new Response(new Uint8Array(buffer), {
      headers: {
        "Content-Type": safeMimeType(link.mimeType),
        "Content-Disposition": contentDisposition(link.filename),
        "Content-Length": String(buffer.length),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    if (error instanceof AttachmentTooLargeError) return emptyResponse(413);
    logger.error("MCP attachment link download failed", { error });
    return emptyResponse(502);
  }
});

function emptyResponse(status: number) {
  return new NextResponse(null, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

// The type and name come from the sender of the mail.
function safeMimeType(mimeType: string | undefined) {
  return mimeType && /^[\w.+-]+\/[\w.+-]+$/.test(mimeType)
    ? mimeType
    : "application/octet-stream";
}

function contentDisposition(filename: string | undefined) {
  const encoded = encodeURIComponent(
    filename?.toWellFormed() || "attachment",
  ).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename*=UTF-8''${encoded}`;
}
