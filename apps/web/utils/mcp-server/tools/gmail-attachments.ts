import type { gmail_v1 } from "@googleapis/gmail";
import type { Logger } from "@/utils/logger";
import { getGmailAttachment } from "@/utils/gmail/attachment";
import { getMessage, parseMessage } from "@/utils/gmail/message";
import {
  parseAttachment,
  type ParsedAttachment,
  type AttachmentParseOptions,
} from "@/utils/mcp-server/tools/attachment-parser";

const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;

export class AttachmentTooLargeError extends Error {}

export interface GmailAttachment {
  attachmentId: string;
  filename: string;
  mimeType: string;
  size: number;
}

export function assertAttachmentSize(size: number) {
  if (size > MAX_ATTACHMENT_BYTES) {
    throw new AttachmentTooLargeError(
      `Attachment is ${(size / 1024 / 1024).toFixed(1)} MB, over the ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB get_attachment limit.`,
    );
  }
}

/** Reading the message also proves it lives in this mailbox. */
export async function listGmailAttachments(
  messageId: string,
  gmail: gmail_v1.Gmail,
): Promise<GmailAttachment[]> {
  const message = parseMessage(await getMessage(messageId, gmail, "full"));
  return message.attachments ?? [];
}

export async function findGmailAttachmentMetadata(
  messageId: string,
  attachmentId: string,
  gmail: gmail_v1.Gmail,
  size?: number,
) {
  const attachments = await listGmailAttachments(messageId, gmail);
  return matchGmailAttachment(attachments, attachmentId, size);
}

export function matchGmailAttachment(
  attachments: GmailAttachment[],
  attachmentId: string,
  size?: number,
) {
  const exact = attachments.find((a) => a.attachmentId === attachmentId);
  if (exact) return exact;

  // ponytail: Gmail returns a new attachment id on every messages.get, so the
  // caller's id rarely matches. Guess only when a single candidate is possible;
  // the download itself still works with the old id.
  if (attachments.length === 1) return attachments[0];

  const sameSize = attachments.filter((a) => a.size === size);
  if (sameSize.length === 1) return sameSize[0];
}

export async function downloadGmailAttachment(
  messageId: string,
  attachmentId: string,
  gmail: gmail_v1.Gmail,
  attachmentLogger: Logger,
): Promise<Buffer> {
  attachmentLogger.info("Downloading attachment", { messageId, attachmentId });

  const data = await getGmailAttachment(gmail, messageId, attachmentId);
  if (!data.data) throw new Error("No attachment data returned");

  // Gmail returns base64url-encoded data
  return Buffer.from(data.data, "base64url");
}

export async function downloadAndParseAttachments(
  messageId: string,
  attachments: GmailAttachment[],
  gmail: gmail_v1.Gmail,
  options: AttachmentParseOptions,
  attachmentLogger: Logger,
): Promise<ParsedAttachment[]> {
  if (!attachments || attachments.length === 0) return [];

  attachmentLogger.info("Processing attachments", {
    messageId,
    count: attachments.length,
  });

  const results: ParsedAttachment[] = [];

  for (const attachment of attachments) {
    try {
      const buffer = await downloadGmailAttachment(
        messageId,
        attachment.attachmentId,
        gmail,
        attachmentLogger,
      );
      results.push(
        await parseAttachment(buffer, attachment, options, attachmentLogger),
      );
    } catch (error) {
      attachmentLogger.error("Failed to download/parse attachment", {
        error,
        messageId,
      });
      results.push({
        ...attachment,
        content: {
          type: "unsupported",
          error: `Failed to download: ${error instanceof Error ? error.message : "Unknown error"}`,
        },
      });
    }
  }

  return results;
}
