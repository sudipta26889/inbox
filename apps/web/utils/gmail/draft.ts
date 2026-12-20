import type { gmail_v1 } from "@googleapis/gmail";
import { createScopedLogger } from "@/utils/logger";
import { parseMessage } from "@/utils/gmail/message";
import { GmailLabel } from "@/utils/gmail/label";
import type { DraftStatus, MessageWithPayload } from "@/utils/types";
import { isGmailError } from "@/utils/error";
import {
  withGmailRetry,
  withGmailNonIdempotentWriteRetry,
} from "@/utils/gmail/retry";

import { ensureEmailSendingEnabled } from "@/utils/mail";
import { approveDraftSend, type SendGate } from "@/utils/mail/send-approval";
import { mailboxAttachmentInfo } from "@/utils/mail/attachment-info";
import {
  getGmailAttachmentStream,
  listGmailAttachmentParts,
} from "@/utils/gmail/attachment";

const logger = createScopedLogger("gmail/draft");
const MAX_DRAFT_LOOKUP_PAGES = 10;

export async function getDraft(draftId: string, gmail: gmail_v1.Gmail) {
  try {
    logger.info("Fetching draft", { draftId });
    const response = await withGmailRetry(() =>
      gmail.users.drafts.get({
        userId: "me",
        id: draftId,
        format: "full",
      }),
    );

    logger.info("Draft API response received", {
      draftId,
      responseDraftId: response.data.id,
      embeddedMessageId: response.data.message?.id,
      embeddedThreadId: response.data.message?.threadId,
    });

    const message = parseMessage(response.data.message as MessageWithPayload);

    // Safety: Gmail can sometimes keep a Draft wrapper around a message that has
    // already been sent (moved to Sent). Treat those as "no draft" so cleanup
    // routines don't accidentally delete sent mail.
    const labelIds = message.labelIds ?? [];
    const hasDraftLabel = labelIds.includes(GmailLabel.DRAFT);
    const hasSentLabel = labelIds.includes(GmailLabel.SENT);

    if (!hasDraftLabel || hasSentLabel) {
      logger.info(
        "Draft embedded message is not a draft anymore, returning null",
        {
          draftId,
          embeddedMessageId: message.id,
          embeddedThreadId: message.threadId,
          hasDraftLabel,
          hasSentLabel,
          labelIds,
        },
      );
      return null;
    }

    return { ...message, payload: response.data.message?.payload };
  } catch (error) {
    if (isNotFoundError(error)) {
      logger.info("Draft not found, returning null.", { draftId });
      return null;
    }
    throw error;
  }
}

export async function getDraftIdForMessage(
  gmail: gmail_v1.Gmail,
  messageId: string,
): Promise<string | null> {
  // Gmail draft ids (r-NNN) differ from the draft's message id; drafts.list is
  // the only way to map one to the other.
  let pageToken: string | undefined;
  const seenPageTokens = new Set<string>();
  for (let pageCount = 0; pageCount < MAX_DRAFT_LOOKUP_PAGES; pageCount++) {
    const response = await withGmailRetry(() =>
      gmail.users.drafts.list({
        userId: "me",
        maxResults: 500,
        pageToken,
      }),
    );

    const draft = response.data.drafts?.find(
      (draft) => draft.message?.id === messageId,
    );
    if (draft?.id) return draft.id;

    const nextPageToken = response.data.nextPageToken ?? undefined;
    if (!nextPageToken || seenPageTokens.has(nextPageToken)) return null;
    seenPageTokens.add(nextPageToken);
    pageToken = nextPageToken;
  }

  logger.warn("Stopped draft lookup after reaching the page limit", {
    maxPages: MAX_DRAFT_LOOKUP_PAGES,
  });

  return null;
}

function isNotFoundError(error: unknown): boolean {
  if (isGmailError(error) && error.code === 404) return true;
  // biome-ignore lint/suspicious/noExplicitAny: existing loose external shape
  const err = error as any;

  const statusCode =
    err.response?.data?.error?.code ??
    err.response?.status ??
    err.status ??
    err.code ??
    err.error?.response?.data?.error?.code ??
    err.error?.response?.status ??
    err.error?.status ??
    err.error?.code;

  return statusCode === 404;
}

/**
 * Validates that a draft ID has the expected format.
 * Gmail draft IDs start with 'r-' followed by numbers (e.g., 'r-2497042748957023124').
 * This helps prevent accidentally passing a message ID to the draft delete API.
 */
function isValidGmailDraftId(draftId: string): boolean {
  return /^r-\d+$/.test(draftId);
}

export async function sendDraft(
  gmail: gmail_v1.Gmail,
  draftId: string,
  gate: SendGate = {},
  /** Writes card edits into the draft, keeping its files. */
  updateDraft?: Parameters<typeof approveDraftSend>[0]["update"],
): Promise<{ messageId: string; threadId: string }> {
  // Sending a draft is still sending. Without this the drafts API is a way
  // around the kill switch that guards every other send path.
  ensureEmailSendingEnabled();

  // Same reasoning for the approval gate, which reads the draft so the
  // reviewer sees who it goes to rather than an opaque draft id.
  await approveDraftSend({
    provider: "gmail",
    draftId,
    gate,
    update: updateDraft,
    read: async () => {
      const draft = await getDraft(draftId, gmail);
      return {
        to: draft?.headers?.to || "unknown",
        from: draft?.headers?.from || undefined,
        cc: draft?.headers?.cc || undefined,
        bcc: draft?.headers?.bcc || undefined,
        subject: draft?.subject,
        ...draftBody(draft?.textPlain, draft?.textHtml),
        attachments: mailboxAttachmentInfo(
          listGmailAttachmentParts(draft?.id ?? "", draft?.payload).map(
            ({ attachment }) => attachment,
          ),
          (messageId, attachmentId) =>
            getGmailAttachmentStream(gmail, messageId, attachmentId),
        ),
        threadId: draft?.threadId,
        isReply: !!draft?.headers?.["in-reply-to"],
        // Every drafts.update makes a new message id.
        version: draft?.id,
      };
    },
  });

  logger.info("Sending draft", { draftId });

  const response = await withGmailNonIdempotentWriteRetry(() =>
    gmail.users.drafts.send({
      userId: "me",
      requestBody: {
        id: draftId,
      },
    }),
  );

  const messageId = response.data.id;
  const threadId = response.data.threadId;

  if (!messageId || !threadId) {
    throw new Error("Failed to send draft: missing messageId or threadId");
  }

  logger.info("Draft sent successfully", { draftId, messageId, threadId });

  return { messageId, threadId };
}

export async function deleteDraft(
  gmail: gmail_v1.Gmail,
  draftId: string,
): Promise<boolean> {
  // Log detailed info about the draft ID format for debugging
  logger.info("Attempting to delete draft", {
    draftId,
    draftIdLength: draftId.length,
    startsWithR: draftId.startsWith("r-"),
    isValidFormat: isValidGmailDraftId(draftId),
  });

  // Warn but don't block if draft ID format is unexpected
  // This helps us identify potential issues without breaking functionality
  if (!isValidGmailDraftId(draftId)) {
    logger.warn(
      "Draft ID does not match expected Gmail format (r-NNNNN). This may indicate an issue.",
      { draftId },
    );
  }

  try {
    // Defensive check: only delete if this is still a real draft.
    const existingDraft = await getDraft(draftId, gmail);
    if (!existingDraft) {
      logger.warn("Draft not found or no longer a draft, skipping deletion.", {
        draftId,
      });
      return false;
    }

    const response = await withGmailRetry(() =>
      gmail.users.drafts.delete({
        userId: "me",
        id: draftId,
      }),
    );
    if (response.status !== 200 && response.status !== 204) {
      throw new Error(`Unexpected draft deletion status: ${response.status}`);
    }
    logger.info("Successfully deleted draft", { draftId });
    return true;
  } catch (error) {
    if (isNotFoundError(error)) {
      logger.warn("Draft not found or already deleted, skipping deletion.", {
        draftId,
      });
      return false;
    } else {
      logger.error("Failed to delete draft", { draftId, error });
      throw error;
    }
  }
}

/**
 * What became of a draft: still unsent, sent by a human, or binned.
 *
 * Gmail usually keeps the draft record around after a send, which is what lets
 * us tell "sent" from "deleted". When it has removed the record entirely the
 * draft id alone can't distinguish the two, so pass `threadId` (returned by
 * create_draft) and we resolve it from the thread instead.
 */
export async function getDraftStatus(
  gmail: gmail_v1.Gmail,
  draftId: string,
  threadId?: string,
): Promise<DraftStatus> {
  try {
    const response = await withGmailRetry(() =>
      gmail.users.drafts.get({ userId: "me", id: draftId, format: "metadata" }),
    );

    const message = response.data.message;
    const labelIds = message?.labelIds ?? [];
    const isStillDraft =
      labelIds.includes(GmailLabel.DRAFT) &&
      !labelIds.includes(GmailLabel.SENT);

    return {
      status: isStillDraft ? "draft" : "sent",
      messageId: message?.id ?? undefined,
      threadId: message?.threadId ?? undefined,
    };
  } catch (error) {
    if (!isNotFoundError(error)) throw error;

    logger.info("Draft record gone", { draftId, hasThreadId: !!threadId });
    return threadId
      ? findSentMessageInThread(gmail, threadId)
      : { status: "unknown" };
  }
}

async function findSentMessageInThread(
  gmail: gmail_v1.Gmail,
  threadId: string,
): Promise<DraftStatus> {
  try {
    const thread = await withGmailRetry(() =>
      gmail.users.threads.get({
        userId: "me",
        id: threadId,
        format: "metadata",
      }),
    );

    const sent = (thread.data.messages ?? [])
      .filter((m) => m.labelIds?.includes(GmailLabel.SENT))
      .at(-1);

    if (!sent) return { status: "deleted", threadId };

    return {
      status: "sent",
      messageId: sent.id ?? undefined,
      threadId: sent.threadId ?? threadId,
    };
  } catch (error) {
    if (isNotFoundError(error)) return { status: "deleted", threadId };
    throw error;
  }
}

// An HTML draft goes on the card as Markdown, so an edit keeps its formatting.
function draftBody(text?: string | null, html?: string | null) {
  if (html?.trim()) return { bodyHtml: html };
  return { bodyText: text ?? undefined };
}
