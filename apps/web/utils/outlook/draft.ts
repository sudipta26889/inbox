import type { Message } from "@microsoft/microsoft-graph-types";
import type { OutlookClient } from "@/utils/outlook/client";
import type { Logger } from "@/utils/logger";
import type { DraftStatus } from "@/utils/types";
import { ensureEmailSendingEnabled } from "@/utils/mail";
import { approveDraftSend, type SendGate } from "@/utils/mail/send-approval";
import { mailboxAttachmentInfo } from "@/utils/mail/attachment-info";
import { listOutlookDraftAttachments } from "@/utils/outlook/draft-attachments";
import { getOutlookAttachmentStream } from "@/utils/outlook/attachment";
import { SafeError } from "@/utils/error";
import {
  isNotFoundError,
  isPreconditionFailedError,
} from "@/utils/outlook/errors";
import {
  convertMessage,
  getCategoryMap,
  getFolderIds,
  MESSAGE_EXPAND_ATTACHMENTS,
} from "@/utils/outlook/message";
import {
  withMicrosoftGraphRetry,
  withMicrosoftGraphWriteRetry,
} from "@/utils/outlook/retry";

export async function getDraft({
  client,
  draftId,
  logger,
  includeAttachments = false,
}: {
  client: OutlookClient;
  draftId: string;
  logger: Logger;
  includeAttachments?: boolean;
}) {
  const [draft, categoryMap] = await Promise.all([
    getDraftMessage({ client, draftId, logger, includeAttachments }),
    getCategoryMap(client, logger),
  ]);
  if (!draft) return null;

  return convertMessage(draft.message, draft.folderIds, categoryMap);
}

export async function getDraftReference({
  client,
  messageId,
  logger,
}: {
  client: OutlookClient;
  messageId: string;
  logger: Logger;
}): Promise<{ id: string; version: string } | null> {
  const draft = await getDraftMessage({
    client,
    draftId: messageId,
    logger,
  });
  if (!draft) return null;
  if (!draft.folderIds.drafts) {
    logger.warn("Could not verify the Outlook Drafts folder");
    return null;
  }

  const version = draftVersionFromMessage(draft.message);
  if (!version) {
    logger.warn(
      "Outlook draft omitted etag and changeKey; using an unconditional version",
      { messageId },
    );
  }

  return { id: messageId, version: version ?? "*" };
}

export async function sendDraft({
  client,
  draftId,
  logger,
  gate = {},
  updateDraft,
}: {
  client: OutlookClient;
  draftId: string;
  logger: Logger;
  gate?: SendGate;
  /** Writes card edits into the draft, keeping its files. */
  updateDraft?: Parameters<typeof approveDraftSend>[0]["update"];
}): Promise<{ messageId: string; threadId: string }> {
  // Sending a draft is still sending: kill switch and approval gate apply.
  ensureEmailSendingEnabled();

  // Graph may return 404 while moving a sent draft to Sent Items. Capture the
  // conversation ID before sending so that metadata reads cannot fail a send.
  // The gate reads the rest, so the reviewer sees what the draft sends.
  const approved = await approveDraftSend({
    provider: "outlook",
    draftId,
    gate,
    update: updateDraft,
    read: async () => {
      const draft = (await withMicrosoftGraphRetry(
        () =>
          client
            .getClient()
            .api(`/me/messages/${draftId}`)
            .select(
              "conversationId,conversationIndex,toRecipients,ccRecipients,bccRecipients,from,subject,body",
            )
            .get() as Promise<Message>,
        logger,
      )) as Message;
      const content = draft.body?.content ?? "";
      const files = await listOutlookDraftAttachments({
        client,
        draftId,
        logger,
      });
      if (!files) throw new SafeError("This draft is no longer available.");
      return {
        to: joinRecipients(draft.toRecipients) || "unknown",
        from: draft.from?.emailAddress?.address || undefined,
        cc: joinRecipients(draft.ccRecipients),
        bcc: joinRecipients(draft.bccRecipients),
        subject: draft.subject ?? undefined,
        ...(draft.body?.contentType === "html"
          ? { bodyHtml: content }
          : { bodyText: content }),
        attachments: mailboxAttachmentInfo(files, (messageId, attachmentId) =>
          getOutlookAttachmentStream(client, messageId, attachmentId),
        ),
        threadId: draft.conversationId ?? undefined,
        isReply: isReplyDraft(draft),
        version: files
          .map((file) => file.id)
          .sort()
          .join(","),
      };
    },
  });

  const threadId =
    approved?.threadId ??
    (
      (await withMicrosoftGraphRetry(
        () =>
          client
            .getClient()
            .api(`/me/messages/${draftId}`)
            .select("conversationId")
            .get() as Promise<Message>,
        logger,
      )) as Message
    ).conversationId;

  logger.info("Sending draft", { draftId });

  if (!threadId) {
    throw new Error("Failed to get threadId from draft");
  }

  await withMicrosoftGraphWriteRetry(
    () => client.getClient().api(`/me/messages/${draftId}/send`).post({}),
    logger,
  );

  logger.info("Draft sent successfully", {
    draftId,
    messageId: draftId,
    threadId,
  });

  return { messageId: draftId, threadId };
}

export async function deleteDraft({
  client,
  draftId,
  version,
  logger,
}: {
  client: OutlookClient;
  draftId: string;
  version: string;
  logger: Logger;
}): Promise<boolean> {
  try {
    logger.info("Deleting draft", { draftId });

    const request = client
      .getClient()
      .api(`/me/messages/${draftId}`)
      .header("If-Match", version);

    await withMicrosoftGraphWriteRetry(() => request.delete(), logger);

    logger.info("Draft deleted successfully", { draftId });
    return true;
  } catch (error) {
    if (isNotFoundError(error) || isPreconditionFailedError(error)) {
      logger.info("Draft no longer matches the deletable version", { draftId });
      return false;
    }

    logger.error("Failed to delete draft", { draftId, error });
    throw error;
  }
}

async function getDraftMessage({
  client,
  draftId,
  logger,
  includeAttachments = false,
}: {
  client: OutlookClient;
  draftId: string;
  logger: Logger;
  includeAttachments?: boolean;
}) {
  try {
    const [message, folderIds] = await Promise.all([
      withMicrosoftGraphRetry(() => {
        const request = client.getClient().api(`/me/messages/${draftId}`);
        if (includeAttachments) request.expand(MESSAGE_EXPAND_ATTACHMENTS);
        return request.get() as Promise<Message>;
      }, logger),
      getFolderIds(client, logger),
    ]);

    if (folderIds.drafts && message.parentFolderId !== folderIds.drafts) {
      logger.info("Draft is no longer in Drafts folder, treating as deleted.", {
        draftId,
      });
      return null;
    }

    return { message, folderIds };
  } catch (error) {
    if (isNotFoundError(error)) {
      logger.info("Draft not found, returning null.", { draftId });
      return null;
    }

    throw error;
  }
}

function draftVersionFromMessage(message: Message): string | undefined {
  const etag = (message as { "@odata.etag"?: string })["@odata.etag"];
  if (etag) return etag;
  if (!message.changeKey) return;
  return message.changeKey.startsWith("W/")
    ? message.changeKey
    : `W/"${message.changeKey}"`;
}

/**
 * What became of a draft. On Graph the message keeps its id after sending and
 * simply moves folder, so the folder is an exact answer — no thread lookup
 * needed, unlike Gmail.
 */
export async function getDraftStatus({
  client,
  draftId,
  logger,
}: {
  client: OutlookClient;
  draftId: string;
  logger: Logger;
}): Promise<DraftStatus> {
  try {
    const [message, folderIds] = await Promise.all([
      withMicrosoftGraphRetry(
        () =>
          client
            .getClient()
            .api(`/me/messages/${draftId}`)
            .select("id,conversationId,parentFolderId,isDraft")
            .get() as Promise<Message>,
        logger,
      ),
      getFolderIds(client, logger),
    ]);

    const ids = {
      messageId: message.id ?? undefined,
      threadId: message.conversationId ?? undefined,
    };

    if (message.parentFolderId === folderIds.drafts) {
      return { status: "draft", ...ids };
    }
    if (message.parentFolderId === folderIds.sentitems) {
      return { status: "sent", ...ids };
    }
    if (message.parentFolderId === folderIds.deleteditems) {
      return { status: "deleted", ...ids };
    }

    // Filed somewhere else entirely: it left Drafts, but we can't claim how.
    logger.info("Draft is in an unexpected folder", {
      draftId,
      parentFolderId: message.parentFolderId,
    });
    return { status: "unknown", ...ids };
  } catch (error) {
    if (isNotFoundError(error)) return { status: "deleted" };
    throw error;
  }
}

function joinRecipients(
  recipients:
    | { emailAddress?: { address?: string | null } | null }[]
    | null
    | undefined,
): string | undefined {
  const addresses = (recipients ?? [])
    .map((recipient) => recipient.emailAddress?.address)
    .filter((address): address is string => !!address);
  return addresses.length ? addresses.join(", ") : undefined;
}

// Graph gives unsent drafts no In-Reply-To header. conversationIndex is 22
// bytes for a new conversation and longer once it answers a message; forwards
// grow it too, so those are told apart by subject.
function isReplyDraft({ conversationIndex, subject }: Message) {
  return (
    Buffer.from(conversationIndex ?? "", "base64").length > 22 &&
    !/^\s*fwd?:/i.test(subject ?? "")
  );
}
