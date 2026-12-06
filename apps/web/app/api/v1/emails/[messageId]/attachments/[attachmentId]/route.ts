import { NextResponse } from "next/server";
import { withAccountApiKey } from "@/utils/api-middleware";
import { getGmailClientForEmail } from "@/utils/email-account-client";
import { isGoogleProvider } from "@/utils/email/provider-types";
import { SafeError } from "@/utils/error";
import {
  assertAttachmentSize,
  AttachmentTooLargeError,
  downloadGmailAttachment,
  findGmailAttachmentMetadata,
} from "@/utils/mcp-server/tools/gmail-attachments";
import { resolveUserAccount } from "@/app/api/v1/emails/resolve-account";
import {
  attachmentPathParamsSchema,
  attachmentQuerySchema,
} from "@/app/api/v1/emails/validation";

export const GET = withAccountApiKey(
  "v1/emails/attachment",
  ["EMAILS_READ"],
  async (request, { params }) => {
    const { userId, emailAccountId, provider } = request.apiAuth;
    const { messageId, attachmentId } = attachmentPathParamsSchema.parse(
      await params,
    );
    const { account } = attachmentQuerySchema.parse({
      account: new URL(request.url).searchParams.get("account") ?? undefined,
    });

    // Like the other email routes: any mailbox the key's user can reach, and
    // the key's own when none is named.
    const mailbox =
      account === undefined
        ? { emailAccountId, provider }
        : await resolveUserAccount({
            userId,
            requestedAccountId: account,
          });
    if (!mailbox) {
      throw new SafeError(
        "Requested account is not linked to this API key's user",
        403,
      );
    }
    if (!isGoogleProvider(mailbox.provider)) {
      return errorResponse("Attachments are supported for Gmail only", 400);
    }

    const gmail = await getGmailClientForEmail({
      emailAccountId: mailbox.emailAccountId,
      logger: request.logger,
    });

    try {
      const attachment = await findGmailAttachmentMetadata(
        messageId,
        attachmentId,
        gmail,
      );
      // Check the advertised size first so an oversized file is never downloaded.
      if (attachment) assertAttachmentSize(attachment.size);

      const buffer = await downloadGmailAttachment(
        messageId,
        attachmentId,
        gmail,
        request.logger,
      );
      assertAttachmentSize(buffer.length);

      return new Response(new Uint8Array(buffer), {
        headers: {
          "Content-Type": safeMimeType(attachment?.mimeType),
          "Content-Disposition": contentDisposition(attachment?.filename),
          "Content-Length": String(buffer.length),
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch (error) {
      if (error instanceof AttachmentTooLargeError) {
        return errorResponse("Attachment is too large", 413);
      }
      if (isMissingInGmail(error)) {
        return errorResponse("Attachment not found", 404);
      }
      throw error;
    }
  },
);

function errorResponse(error: string, status: number) {
  return NextResponse.json({ error }, { status });
}

// The type and name come from the sender of the mail.
function safeMimeType(mimeType: string | undefined) {
  return mimeType && /^[\w.+-]+\/[\w.+-]+$/.test(mimeType)
    ? mimeType
    : "application/octet-stream";
}

function contentDisposition(filename: string | undefined) {
  const name = filename?.toWellFormed().replace(/["\r\n]/g, "") || "attachment";
  const fallback = name.replace(/[^\x20-\x7e]|\\/g, "_");
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

// Gmail answers a made-up id with a 400 rather than a 404.
function isMissingInGmail(error: unknown) {
  const { code, status, message } = error as {
    code?: unknown;
    status?: unknown;
    message?: string;
  };
  const httpStatus = Number(status ?? code);
  return (
    httpStatus === 404 ||
    (httpStatus === 400 &&
      /invalid (attachment token|id value)/i.test(message ?? ""))
  );
}
