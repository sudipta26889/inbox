import { env } from "@/env";
import { approvalSummary } from "@/utils/dharahil/card-summary";
import { requireApprovalIfGated } from "@/utils/dharahil/require-approval";
import {
  cutCardText,
  maskAddress,
  maskRecipients,
} from "@/utils/dharahil/mask";
import prisma from "@/utils/prisma";
import { sanitizeAgentHtml } from "@/utils/mail/sanitize-agent-html";
import { accessibleEmailAccountWhere } from "@/utils/email-account-access";
import { getCallerUserId } from "@/utils/mcp-server/tool-context";
import {
  ATTACHMENT_LINK_TTL_SECONDS,
  createAttachmentLink,
} from "@/utils/redis/attachment-link";
import { isRedisConfigured } from "@/utils/redis/configured";
import { getGmailClientWithRefresh } from "@/utils/gmail/client";
import { createOutlookClient } from "@/utils/outlook/client";
import type { Attachment as MailAttachment } from "nodemailer/lib/mailer";
import {
  parseMcpAttachments,
  resolveMcpAttachments,
} from "./attachment-source";
import { isGoogleProvider } from "@/utils/email/provider-types";
import { formatSendAsAddress } from "@/utils/email/send-as";
import { getGmailSignatures } from "@/utils/gmail/signature-settings";
import { createEmailProvider } from "@/utils/email/provider";
import type { EmailProvider } from "@/utils/email/types";
import { GmailLabel } from "@/utils/gmail/label";
import { getEmailUrl } from "@/utils/url";
import { createScopedLogger } from "@/utils/logger";
import type { DraftStatus, ParsedMessage } from "@/utils/types";
import type { McpToolContext } from "./registry";
import {
  getMessage as getGmailMessage,
  parseMessage,
} from "@/utils/gmail/message";
import { getMessage as getOutlookMessage } from "@/utils/outlook/message";
import { extractEmailId } from "./url-parser";
import { getThread } from "@/utils/gmail/thread";
import {
  assertAttachmentSize,
  downloadAndParseAttachments,
  downloadGmailAttachment,
  listGmailAttachments,
  matchGmailAttachment,
  type GmailAttachment,
} from "./gmail-attachments";

const logger = createScopedLogger("mcp-email-tools");

// 48 KB: its base64 still fits in one tool result.
const MAX_CHUNK_BYTES = 49_152;

type SendAsAlias = { email: string; displayName?: string };

/**
 * Decode HTML entities in a string
 */
function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (match, dec) => String.fromCharCode(dec))
    .replace(/&#x([0-9a-fA-F]+);/g, (match, hex) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
}

/**
 * Search emails using Gmail or Outlook API
 */
export async function searchEmails(
  context: McpToolContext,
  params: { query: string; maxResults?: number },
) {
  logger.info("MCP tool: search_emails", {
    userId: context.userId,
    emailAccountId: context.emailAccountId,
    query: params.query,
  });

  // Get email account with provider info
  const emailAccount = await prisma.emailAccount.findUnique({
    where: { id: context.emailAccountId },
    include: { account: true },
  });

  if (!emailAccount) {
    throw new Error("Email account not found");
  }

  const maxResults = Math.min(params.maxResults || 10, 50);
  const isGmail = isGoogleProvider(emailAccount.account?.provider);

  if (isGmail) {
    const gmail = await getGmailClientWithRefresh({
      accessToken: emailAccount.account?.access_token,
      refreshToken: emailAccount.account?.refresh_token,
      expiresAt: emailAccount.account?.expires_at
        ? new Date(emailAccount.account.expires_at).getTime()
        : null,
      emailAccountId: emailAccount.id,
      logger,
    });

    const response = await gmail.users.messages.list({
      userId: "me",
      q: params.query,
      maxResults,
    });

    const messages = response.data.messages || [];

    // Fetch basic details for each message
    const detailedMessages = await Promise.all(
      messages.slice(0, 10).map(async (msg) => {
        try {
          const details = await gmail.users.messages.get({
            userId: "me",
            id: msg.id!,
            format: "metadata",
            metadataHeaders: ["From", "To", "Subject", "Date"],
          });

          const headers = details.data.payload?.headers || [];
          const getHeader = (name: string) =>
            headers.find((h) => h.name === name)?.value || "";

          return {
            id: msg.id,
            threadId: msg.threadId,
            from: getHeader("From"),
            to: getHeader("To"),
            subject: getHeader("Subject"),
            date: getHeader("Date"),
            snippet: decodeHtmlEntities(details.data.snippet || ""),
          };
        } catch (error) {
          logger.error("Failed to fetch message details", {
            error,
            msgId: msg.id,
          });
          return null;
        }
      }),
    );

    return {
      results: detailedMessages.filter((m) => m !== null),
      count: messages.length,
      hasMore: messages.length === maxResults,
    };
  } else {
    // Outlook
    const outlook = createOutlookClient(
      emailAccount.account.access_token!,
      logger,
    );

    const response = await outlook
      .getClient()
      .api("/me/messages")
      .search(params.query)
      .top(maxResults)
      .select("id,subject,from,receivedDateTime,bodyPreview")
      .get();

    const messages = response.value || [];

    return {
      results: messages.map((msg: any) => ({
        id: msg.id,
        from: msg.from?.emailAddress?.address || "",
        subject: msg.subject || "",
        date: msg.receivedDateTime || "",
        snippet: decodeHtmlEntities(msg.bodyPreview || ""),
      })),
      count: messages.length,
      hasMore: messages.length === maxResults,
    };
  }
}

/**
 * Search emails across multiple accounts or a specific account
 */
export async function searchEmailsMultiAccount(
  context: McpToolContext,
  params: { query: string; maxResults?: number; emailAccountId?: string },
) {
  logger.info("MCP tool: search_emails_multi_account", {
    userId: context.userId,
    query: params.query,
    emailAccountId: params.emailAccountId,
  });

  // Get email accounts - either specific one or all
  const emailAccounts = await prisma.emailAccount.findMany({
    where: {
      ...accessibleEmailAccountWhere(getCallerUserId(context)),
      ...(params.emailAccountId ? { id: params.emailAccountId } : {}),
    },
    include: { account: true },
  });

  if (emailAccounts.length === 0) {
    return {
      results: [],
      accountsSearched: 0,
      totalCount: 0,
      message: params.emailAccountId
        ? `Email account not found or not linked to your user. Account ID: ${params.emailAccountId}`
        : "No email accounts configured",
    };
  }

  const maxResults = Math.min(params.maxResults || 10, 50);

  // Search each account and combine results
  const searchResults = await Promise.all(
    emailAccounts.map(async (emailAccount) => {
      try {
        const accountContext = {
          ...context,
          emailAccountId: emailAccount.id,
        };
        const results = await searchEmails(accountContext, {
          query: params.query,
          maxResults,
        });

        return {
          accountId: emailAccount.id,
          accountEmail: emailAccount.email,
          provider: emailAccount.account?.provider || "unknown",
          ...results,
        };
      } catch (error) {
        logger.error("Failed to search account", {
          error,
          accountEmail: emailAccount.email,
        });
        return {
          accountId: emailAccount.id,
          accountEmail: emailAccount.email,
          provider: emailAccount.account?.provider || "unknown",
          results: [],
          count: 0,
          hasMore: false,
          error: "Failed to search this account",
        };
      }
    }),
  );

  // Flatten and combine all results
  const allResults = searchResults.flatMap((result) =>
    result.results.map((email: any) => ({
      ...email,
      accountId: result.accountId,
      accountEmail: result.accountEmail,
      provider: result.provider,
    })),
  );

  return {
    results: allResults,
    accountsSearched: emailAccounts.length,
    totalCount: allResults.length,
    byAccount: searchResults.map((r) => ({
      accountId: r.accountId,
      accountEmail: r.accountEmail,
      provider: r.provider,
      count: r.count,
      hasMore: r.hasMore,
      error: r.error,
    })),
  };
}

/**
 * Get full email details by ID
 */
export async function getEmail(
  context: McpToolContext,
  params: { emailId: string; emailAccountId?: string },
) {
  // Check if this is a Gmail search URL - automatically search instead
  if (
    params.emailId.includes("mail.google.com") &&
    params.emailId.includes("#search/")
  ) {
    // Extract search query from URL
    const searchMatch = params.emailId.match(/#search\/([^/]+)\//);
    const searchQuery = searchMatch?.[1]?.replace(/\+/g, " ") || "";

    if (!searchQuery) {
      throw new Error(
        `Unable to extract search query from Gmail URL: ${params.emailId}`,
      );
    }

    // Automatically search for the emails
    logger.info("Gmail search URL detected, searching for emails", {
      query: searchQuery,
      originalUrl: params.emailId,
    });

    try {
      const searchResults = await searchEmailsMultiAccount(context, {
        query: searchQuery,
        maxResults: 10,
        emailAccountId: params.emailAccountId,
      });

      logger.info("Search results for Gmail URL", {
        resultKeys: Object.keys(searchResults),
        resultsCount: searchResults.results?.length || 0,
        sampleResult: searchResults.results?.[0],
      });

      // Return search results with helpful message
      return {
        _note:
          "Gmail search URL provided. Showing search results instead. Use get_email with a specific email ID from below to fetch full details.",
        searchQuery,
        originalUrl: params.emailId,
        ...searchResults,
      };
    } catch (error) {
      logger.error("Error searching emails from Gmail URL", {
        error,
        query: searchQuery,
      });
      throw error;
    }
  }

  // Check if this is a Gmail inbox/label URL with base64url ID (UI format)
  // These IDs might work with the threads.get API instead of messages.get
  const isLikelyThreadId =
    params.emailId.includes("mail.google.com") &&
    (params.emailId.includes("#inbox/") ||
      params.emailId.includes("#label/") ||
      params.emailId.includes("#starred/") ||
      params.emailId.includes("#sent/")) &&
    /[A-Z]/.test(params.emailId); // Base64url IDs contain uppercase letters

  // Extract email ID from Gmail URL if provided
  const emailId = extractEmailId(params.emailId);

  const targetAccountId = params.emailAccountId || context.emailAccountId;

  logger.info("MCP tool: get_email", {
    userId: context.userId,
    requestedAccountId: params.emailAccountId,
    defaultAccountId: context.emailAccountId,
    targetAccountId,
    emailId,
    originalInput: params.emailId !== emailId ? params.emailId : undefined,
  });

  // Helper function to fetch email from a specific account
  const fetchFromAccount = async (accountId: string) => {
    const emailAccount = await findAccessibleEmailAccount(context, accountId);

    const isGmail = isGoogleProvider(emailAccount.account?.provider);

    if (isGmail) {
      const gmail = await getGmailClientForAccount(emailAccount);

      // Try to fetch as a thread first if it looks like a UI thread ID
      if (isLikelyThreadId) {
        try {
          logger.trace("Attempting to fetch as thread (UI ID format)", {
            emailId,
          });
          const thread = await getThread(emailId, gmail);

          // Get the first (most recent) message from the thread
          const firstMessage = thread.messages?.[0];
          if (firstMessage) {
            const message = parseMessage(firstMessage);

            // Download and parse attachments
            const gmailAttachments: GmailAttachment[] =
              message.attachments?.map((a) => ({
                attachmentId: a.attachmentId, // ParsedMessage.Attachment uses 'attachmentId'
                filename: a.filename,
                mimeType: a.mimeType,
                size: a.size,
              })) || [];

            const parsedAttachments = await downloadAndParseAttachments(
              message.id || emailId,
              gmailAttachments,
              gmail,
              {
                maxSizeBytes: 10 * 1024 * 1024, // 10MB limit for non-PDF files
                parsePdf: true,
                parseImages: false,
                parseDocuments: false,
                maxPdfPages: 50, // Parse up to 50 pages for large PDFs
                streamLargePdfs: true, // Enable streaming for PDFs >10MB
              },
              logger,
            );

            return {
              id: message.id || "",
              threadId: thread.id || "",
              from: message.headers?.from || "",
              to: message.headers?.to || "",
              cc: message.headers?.cc || "",
              subject: message.headers?.subject || "",
              date: message.headers?.date || "",
              textPlain: message.textPlain || "",
              textHtml: message.textHtml || "",
              snippet: message.snippet || "",
              attachments: parsedAttachments,
              accountId: emailAccount.id,
              accountEmail: emailAccount.email,
            };
          }
        } catch (threadError) {
          logger.trace("Thread fetch failed, trying message fetch", {
            error: threadError,
          });
          // Fall through to regular message fetch
        }
      }

      // Regular message fetch
      const rawMessage = await getGmailMessage(emailId, gmail, "full");
      const message = parseMessage(rawMessage);

      // Download and parse attachments
      const gmailAttachments: GmailAttachment[] =
        message.attachments?.map((a) => ({
          attachmentId: a.attachmentId, // ParsedMessage.Attachment uses 'attachmentId'
          filename: a.filename,
          mimeType: a.mimeType,
          size: a.size,
        })) || [];

      const parsedAttachments = await downloadAndParseAttachments(
        message.id || emailId,
        gmailAttachments,
        gmail,
        {
          maxSizeBytes: 10 * 1024 * 1024, // 10MB limit for non-PDF files
          parsePdf: true,
          parseImages: false,
          parseDocuments: false,
          maxPdfPages: 50, // Parse up to 50 pages for large PDFs
          streamLargePdfs: true, // Enable streaming for PDFs >10MB
        },
        logger,
      );

      return {
        id: message.id || "",
        threadId: message.threadId || "",
        from: message.headers?.from || "",
        to: message.headers?.to || "",
        cc: message.headers?.cc || "",
        subject: message.headers?.subject || "",
        date: message.headers?.date || "",
        textPlain: message.textPlain || "",
        textHtml: message.textHtml || "",
        snippet: message.snippet || "",
        attachments: parsedAttachments,
        accountId: emailAccount.id,
        accountEmail: emailAccount.email,
      };
    } else {
      const outlook = createOutlookClient(
        emailAccount.account.access_token!,
        logger,
      );
      const message = await getOutlookMessage(emailId, outlook, logger);

      return {
        id: message.id,
        threadId: message.conversationIndex || "",
        from: message.headers.from,
        to: message.headers.to,
        cc: message.headers.cc,
        subject: message.headers.subject,
        date: message.headers.date,
        textPlain: message.textPlain || "",
        textHtml: message.textHtml || "",
        snippet: message.snippet || "",
        attachments:
          message.attachments?.map((a) => ({
            filename: a.filename,
            mimeType: a.mimeType,
            size: a.size,
          })) || [],
        accountId: emailAccount.id,
        accountEmail: emailAccount.email,
      };
    }
  };

  return withAccountFallback(
    context,
    params.emailAccountId,
    fetchFromAccount,
    (accountCount) =>
      `Email ID "${emailId}" not found in any of your ${accountCount} linked email accounts.`,
  );
}

/**
 * Download one Gmail attachment as base64. Read-only: it never modifies the
 * message (no label, read-state or other write).
 */
export async function getAttachment(
  context: McpToolContext,
  params: {
    messageId: string;
    attachmentId: string;
    emailAccountId?: string;
    offset?: number;
    length?: number;
  },
) {
  const chunked = params.offset !== undefined || params.length !== undefined;
  const offset = params.offset ?? 0;
  const length = params.length ?? MAX_CHUNK_BYTES;
  if (!Number.isInteger(offset) || offset < 0) {
    throw new Error("offset must be a whole number of bytes, 0 or more");
  }
  if (!Number.isInteger(length) || length < 1) {
    throw new Error("length must be a whole number of bytes, 1 or more");
  }

  const { gmail, attachments, attachment } = await resolveGmailAttachment(
    context,
    "get_attachment",
    params,
  );

  const buffer = await downloadGmailAttachment(
    params.messageId,
    params.attachmentId,
    gmail,
    logger,
  );
  assertAttachmentSize(buffer.length);

  const metadata =
    attachment ??
    matchGmailAttachment(attachments, params.attachmentId, buffer.length);
  const file = {
    filename: metadata?.filename,
    mimeType: metadata?.mimeType,
    size: buffer.length,
  };
  if (!chunked) return { ...file, data: buffer.toString("base64") };

  const chunk = buffer.subarray(
    offset,
    offset + Math.min(length, MAX_CHUNK_BYTES),
  );
  return {
    ...file,
    offset,
    length: chunk.length,
    data: chunk.toString("base64"),
    done: offset + chunk.length >= buffer.length,
  };
}

/**
 * A short-lived URL for one Gmail attachment, for files too large to return in
 * a tool result. The file is downloaded here only when its size is the one way
 * left to tell which attachment it is.
 */
export async function getAttachmentLink(
  context: McpToolContext,
  params: { messageId: string; attachmentId: string; emailAccountId?: string },
) {
  if (!isRedisConfigured()) {
    throw new Error(
      "get_attachment_link is unavailable: this server has no Redis to store links. Use get_attachment with offset/length instead.",
    );
  }

  const { accountId, gmail, attachments, attachment } =
    await resolveGmailAttachment(context, "get_attachment_link", params);

  let metadata = attachment;
  let size = attachment?.size;
  if (!metadata) {
    const buffer = await downloadGmailAttachment(
      params.messageId,
      params.attachmentId,
      gmail,
      logger,
    );
    assertAttachmentSize(buffer.length);
    size = buffer.length;
    metadata = matchGmailAttachment(attachments, params.attachmentId, size);
  }

  const token = await createAttachmentLink({
    userId: getCallerUserId(context),
    emailAccountId: accountId,
    messageId: params.messageId,
    attachmentId: params.attachmentId,
    filename: metadata?.filename,
    mimeType: metadata?.mimeType,
  });

  return {
    filename: metadata?.filename,
    mimeType: metadata?.mimeType,
    size,
    url: `${env.NEXT_PUBLIC_BASE_URL}/api/mcp-attachment/${token}`,
    expiresAt: new Date(
      Date.now() + ATTACHMENT_LINK_TTL_SECONDS * 1000,
    ).toISOString(),
  };
}

/**
 * List all email accounts for the authenticated user
 */
export async function listEmailAccounts(
  context: McpToolContext,
  params: Record<string, never>,
) {
  logger.info("MCP tool: list_email_accounts", {
    userId: context.userId,
  });

  const emailAccounts = await prisma.emailAccount.findMany({
    where: accessibleEmailAccountWhere(getCallerUserId(context)),
    include: { account: true },
    orderBy: { createdAt: "asc" },
  });

  const aliases = await Promise.all(emailAccounts.map(getSendAsAliases));

  return {
    accounts: emailAccounts.map((account, index) => ({
      id: account.id,
      email: account.email,
      provider: account.account?.provider || "unknown",
      isDefault: account.id === context.emailAccountId,
      aliases: aliases[index],
    })),
    count: emailAccounts.length,
  };
}

/**
 * Send a new email
 */
export async function sendEmail(
  context: McpToolContext,
  params: {
    to: string[];
    subject: string;
    body: string;
    from?: string;
    cc?: string[];
    bcc?: string[];
    replyToMessageId?: string;
    attachments?: unknown;
  },
) {
  logger.info("MCP tool: send_email", {
    userId: context.userId,
    emailAccountId: context.emailAccountId,
    attachmentCount: Array.isArray(params.attachments)
      ? params.attachments.length
      : 0,
  });
  logger.trace("send_email params", {
    to: params.to,
    subject: params.subject,
    from: params.from,
  });

  assertMessageParams(params);

  // The provider path is the single send chokepoint, so the kill switch and
  // the DharaHIL approval gate apply here exactly as for in-app sends.
  const { provider, from } = await getDraftProvider(context, params.from);

  const replyToEmail = params.replyToMessageId
    ? await getReplyTarget(provider, params.replyToMessageId)
    : undefined;

  // Every file is read and checked before the send, so a bad one sends nothing.
  const files = await resolveMcpAttachments(
    parseMcpAttachments(params.attachments),
  );

  const result = await provider.sendEmailWithHtml({
    ...(replyToEmail && { replyToEmail }),
    ...(from && { from }),
    to: params.to.join(", "),
    subject: params.subject,
    messageHtml: toMessageHtml(params.body),
    cc: params.cc?.join(", "),
    bcc: params.bcc?.join(", "),
    ...(files.length && {
      attachments: files.map((file) => ({
        filename: file.filename,
        contentType: file.contentType,
        content: file.content.toString("base64"),
        size: file.content.length,
      })),
    }),
  });

  return {
    success: true,
    messageId: result.messageId || "",
    threadId: result.threadId || "",
  };
}

/**
 * Create an unsent draft. Same shape as sendEmail, but nothing leaves the
 * mailbox until a human opens `webUrl` and sends it.
 */
export async function createDraft(
  context: McpToolContext,
  params: {
    to: string[];
    subject: string;
    body: string;
    from?: string;
    cc?: string[];
    bcc?: string[];
    isHtml?: boolean;
    threadId?: string;
    inReplyTo?: string;
    attachments?: unknown;
  },
) {
  logger.info("MCP tool: create_draft", {
    userId: context.userId,
    emailAccountId: context.emailAccountId,
    attachmentCount: Array.isArray(params.attachments)
      ? params.attachments.length
      : 0,
  });
  logger.trace("create_draft params", {
    to: params.to,
    subject: params.subject,
    from: params.from,
  });

  assertMessageParams(params);

  const { provider, emailAccount, from } = await getDraftProvider(
    context,
    params.from,
  );

  const files = await resolveMcpAttachments(
    parseMcpAttachments(params.attachments),
  );

  const draft = await provider.createDraft({
    ...(from && { from }),
    to: params.to.join(", "),
    subject: params.subject,
    messageHtml: toMessageHtml(params.body, params.isHtml),
    cc: params.cc?.join(", "),
    bcc: params.bcc?.join(", "),
    threadId: params.threadId,
    replyToMessageId: params.inReplyTo,
    attachments: files.length ? toMailAttachments(files) : undefined,
  });

  return {
    success: true,
    draftId: draft.id,
    threadId: draft.threadId,
    webUrl: draftWebUrl(emailAccount, draft.threadId || draft.id),
  };
}

/**
 * Revise an existing draft in place. Omitted fields keep their current value,
 * so an agent can fix wording after human feedback without making a duplicate.
 */
export async function updateDraft(
  context: McpToolContext,
  params: {
    draftId: string;
    subject?: string;
    body?: string;
    to?: string[];
    cc?: string[];
    bcc?: string[];
    isHtml?: boolean;
    from?: string;
    attachments?: unknown;
    removeAttachments?: unknown;
  },
) {
  logger.info("MCP tool: update_draft", {
    userId: context.userId,
    emailAccountId: context.emailAccountId,
  });

  assertDraftId(params.draftId);

  const { provider, emailAccount, from } = await getDraftProvider(
    context,
    params.from,
  );

  const fileChanges = await prepareDraftFileChanges(provider, params);

  await provider.updateDraft(params.draftId, {
    ...(from && { from }),
    subject: params.subject,
    messageHtml:
      params.body === undefined
        ? undefined
        : toMessageHtml(params.body, params.isHtml),
    to: params.to?.join(", "),
    cc: params.cc?.join(", "),
    bcc: params.bcc?.join(", "),
    ...fileChanges,
  });

  const updated = await provider.getDraft(params.draftId);

  return {
    success: true,
    draftId: params.draftId,
    threadId: updated?.threadId ?? "",
    webUrl: draftWebUrl(emailAccount, updated?.threadId || params.draftId),
    attachments: (updated?.attachments ?? []).map((attachment) => ({
      filename: attachment.filename,
      mimeType: attachment.mimeType,
      size: attachment.size,
    })),
  };
}

/**
 * List unsent drafts, newest first.
 */
export async function listDrafts(
  context: McpToolContext,
  params: { maxResults?: number; from?: string },
) {
  logger.info("MCP tool: list_drafts", {
    userId: context.userId,
    emailAccountId: context.emailAccountId,
  });

  const { provider, emailAccount } = await getDraftProvider(
    context,
    params.from,
  );

  const maxResults = Math.min(params.maxResults || 20, 50);
  const drafts = await provider.getDrafts({ maxResults });

  return {
    drafts: drafts.map((draft) => summarizeDraft(draft, emailAccount)),
    count: drafts.length,
    account: emailAccount.email,
  };
}

/**
 * Fetch one draft and what became of it. "sent" and "deleted" are opposite
 * outcomes for a review loop, so they are reported distinctly rather than
 * collapsing into a single "not found".
 */
export async function getDraftDetail(
  context: McpToolContext,
  params: { draftId: string; threadId?: string; from?: string },
) {
  logger.info("MCP tool: get_draft", {
    userId: context.userId,
    emailAccountId: context.emailAccountId,
  });

  assertDraftId(params.draftId);

  const { provider, emailAccount } = await getDraftProvider(
    context,
    params.from,
  );

  const draft = await provider.getDraft(params.draftId);

  if (draft) {
    return {
      found: true,
      status: "draft" as const,
      ...summarizeDraft(draft, emailAccount),
      body: draft.textPlain ?? draft.textHtml ?? "",
    };
  }

  const outcome = await provider.getDraftStatus(
    params.draftId,
    params.threadId,
  );

  return {
    found: false,
    status: outcome.status,
    draftId: params.draftId,
    threadId: outcome.threadId,
    messageId: outcome.messageId,
    webUrl:
      outcome.threadId || outcome.messageId
        ? draftWebUrl(emailAccount, outcome.threadId || outcome.messageId!)
        : undefined,
    message: DRAFT_OUTCOME_MESSAGE[outcome.status],
  };
}

const DRAFT_OUTCOME_MESSAGE: Record<DraftStatus["status"], string> = {
  draft: "Draft still unsent.",
  sent: "A human reviewed and sent this draft. See messageId for the sent message.",
  deleted: "A human deleted this draft without sending it.",
  unknown:
    "Draft is gone but the outcome could not be determined. Pass the threadId returned by create_draft to resolve whether it was sent.",
};

const DRAFT_NOT_FOUND_MESSAGE =
  "Draft not found. It was either already sent, already deleted, or belongs to a different account.";

/**
 * Delete a superseded draft. Unsent mail only — a draft that has already been
 * sent is no longer a draft, and the provider read returns nothing for it.
 */
export async function deleteDraft(
  context: McpToolContext,
  params: { draftId: string; from?: string },
) {
  logger.info("MCP tool: delete_draft", {
    userId: context.userId,
    emailAccountId: context.emailAccountId,
  });

  assertDraftId(params.draftId);

  const { provider, emailAccount } = await getDraftProvider(
    context,
    params.from,
  );

  const existing = await provider.getDraft(params.draftId);
  if (!existing) {
    return {
      success: false,
      draftId: params.draftId,
      message: DRAFT_NOT_FOUND_MESSAGE,
    };
  }

  await requireApprovalIfGated(async () =>
    buildDeleteDraftApproval(
      context,
      params.draftId,
      existing,
      emailAccount.email,
    ),
  );

  await provider.deleteDraft(params.draftId);

  return { success: true, draftId: params.draftId };
}

function buildDeleteDraftApproval(
  context: McpToolContext,
  draftId: string,
  draft: ParsedMessage,
  mailbox: string,
) {
  const { to, cc, bcc } = draft.headers ?? {};
  const body = draft.textPlain ?? draft.textHtml ?? "";

  return {
    toolName: "delete_draft",
    toolArgs: {
      draftId,
      mailbox,
      to,
      cc,
      bcc,
      subject: draft.subject,
      body,
    },
    cardArgs: {
      mailbox: maskAddress(mailbox),
      to: maskRecipients(to),
      cc: maskRecipients(cc),
      bcc: maskRecipients(bcc),
      subject: cutCardText(draft.subject ?? ""),
      body: `${Array.from(body).length} characters`,
    },
    context: {
      agentId: "inbox-draft-provider",
      runId: context.userId,
      gateRunId: `delete_draft_${context.emailAccountId}`,
      stepId: "delete_draft",
      contextSummary: approvalSummary({ what: "a draft deletion" }),
      riskLevel: "HIGH" as const,
      tags: ["delete"],
      idempotencyKey: `delete_draft_${draftId}_${Date.now()}`,
    },
  };
}

/**
 * Send a reviewed draft exactly as saved. The provider's draft send applies the
 * kill switch and the approval gate.
 */
export async function sendDraft(
  context: McpToolContext,
  params: { draftId: string; from?: string },
) {
  logger.info("MCP tool: send_draft", {
    userId: context.userId,
    emailAccountId: context.emailAccountId,
  });

  assertDraftId(params.draftId);

  const { provider } = await getDraftProvider(context, params.from);

  const existing = await provider.getDraft(params.draftId);
  if (!existing) {
    return {
      success: false,
      draftId: params.draftId,
      message: DRAFT_NOT_FOUND_MESSAGE,
    };
  }

  const { messageId, threadId } = await provider.sendDraft(params.draftId);

  return { success: true, draftId: params.draftId, messageId, threadId };
}

// A reply that can't be threaded must fail, never go out as a new email.
async function getReplyTarget(provider: EmailProvider, messageId: string) {
  const message = await provider.getMessage(messageId).catch((error) => {
    logger.warn("Could not load the message being replied to", { error });
    throw new Error(
      `Could not load message "${messageId}" to reply to; nothing was sent. Check the ID and that 'from' is the account holding the message.`,
    );
  });

  // The Gmail send path would consume a draft passed as the reply target.
  if (message.labelIds?.includes(GmailLabel.DRAFT)) {
    throw new Error(
      `Message "${messageId}" is an unsent draft, so nothing was sent. Use send_draft to send it.`,
    );
  }

  return {
    threadId: message.threadId,
    headerMessageId: message.headers["message-id"],
    references: message.headers.references,
    messageId,
  };
}

function assertMessageParams(params: {
  to: string[];
  subject: string;
  body: string;
}) {
  if (!params.to || !Array.isArray(params.to) || params.to.length === 0) {
    throw new Error(
      "Missing required parameter 'to'. Must be a non-empty array of email addresses.",
    );
  }
  if (!params.subject || typeof params.subject !== "string") {
    throw new Error(
      "Missing required parameter 'subject'. Must be a non-empty string.",
    );
  }
  if (!params.body || typeof params.body !== "string") {
    throw new Error(
      "Missing required parameter 'body'. Must be a non-empty string.",
    );
  }
}

// Agent-written HTML is cleaned before the approval gate, so the card shows
// everything the recipient will see.
function toMessageHtml(body: string, isHtml?: boolean) {
  return sanitizeAgentHtml(
    isHtml || body.includes("<") ? body : body.replace(/\n/g, "<br>"),
  );
}

function assertDraftId(draftId: string) {
  if (!draftId || typeof draftId !== "string") {
    throw new Error(
      "Missing required parameter 'draftId'. Use list_drafts to find it.",
    );
  }
}

function toMailAttachments(
  files: Awaited<ReturnType<typeof resolveMcpAttachments>>,
): MailAttachment[] {
  return files.map((file) => ({
    filename: file.filename,
    contentType: file.contentType,
    content: file.content,
  }));
}

/**
 * Everything is fetched and checked here, before the draft is touched, so a
 * failure leaves it exactly as it was. Returns nothing for a text-only update.
 */
async function prepareDraftFileChanges(
  provider: EmailProvider,
  params: {
    draftId: string;
    attachments?: unknown;
    removeAttachments?: unknown;
  },
) {
  const inputs = parseMcpAttachments(params.attachments);
  const names = parseRemoveNames(params.removeAttachments);
  if (!inputs.length && !names.length) return {};

  const current = await provider.getDraftAttachments(params.draftId);
  if (!current) throw new Error(DRAFT_NOT_FOUND_MESSAGE);

  // Never touch inline images: they belong to the body, not the file list.
  const files = current.attachments.filter(
    (attachment) => attachment.disposition === "attachment",
  );
  const missing = names.filter(
    (name) => !files.some((file) => file.filename === name),
  );
  if (missing.length) {
    throw new Error(
      `No attachment named ${missing.map((name) => `"${name}"`).join(", ")} on this draft; nothing changed. Current files: ${
        files.map((file) => `"${file.filename}"`).join(", ") || "none"
      }.`,
    );
  }

  const removed = files.filter((file) => names.includes(file.filename));
  const kept = current.attachments.filter(
    (attachment) => !removed.includes(attachment),
  );
  const added = await resolveMcpAttachments(inputs, {
    count: kept.length,
    bytes: kept.reduce((total, file) => total + file.size, 0),
  });

  return {
    ...(added.length && {
      addAttachments: added.map((file) => ({
        filename: file.filename,
        contentType: file.contentType,
        content: file.content,
      })),
    }),
    ...(removed.length && {
      removeAttachmentIds: removed.map((file) => file.id),
    }),
  };
}

function parseRemoveNames(input: unknown): string[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input) || input.some((name) => typeof name !== "string")) {
    throw new Error("removeAttachments must be an array of filenames.");
  }
  return input;
}

/** `from` is set only when the caller named a send-as alias. */
async function getDraftProvider(context: McpToolContext, from?: string) {
  const { emailAccount, alias } = await resolveFromAccount(context, from);

  const provider = await createEmailProvider({
    emailAccountId: emailAccount.id,
    provider: emailAccount.account?.provider ?? "",
    logger,
  });

  return {
    provider,
    emailAccount,
    from:
      alias &&
      formatSendAsAddress({
        email: alias.email,
        name: alias.displayName,
        isDefault: false,
      }),
  };
}

function draftWebUrl(
  emailAccount: { email: string; account: { provider: string | null } | null },
  id: string,
) {
  return getEmailUrl(
    id,
    emailAccount.email,
    emailAccount.account?.provider ?? undefined,
  );
}

function summarizeDraft(
  draft: ParsedMessage,
  emailAccount: { email: string; account: { provider: string | null } | null },
) {
  // Gmail's draft id is not the message id; every draft tool needs the former.
  const draftId = draft.draftId ?? draft.id;

  return {
    draftId,
    threadId: draft.threadId,
    subject: draft.subject,
    to: draft.headers?.to ?? "",
    cc: draft.headers?.cc,
    bcc: draft.headers?.bcc,
    date: draft.date,
    snippet: draft.snippet,
    attachments: (draft.attachments ?? []).map((attachment) => ({
      filename: attachment.filename,
      mimeType: attachment.mimeType,
      size: attachment.size,
    })),
    webUrl: draftWebUrl(emailAccount, draft.threadId || draftId),
  };
}

/**
 * Resolve which linked account to write from. `from` must match one of the
 * user's own accounts exactly, or a verified send-as alias of one — this is the
 * trust boundary for both send and draft, so failures name the valid accounts
 * rather than falling back.
 */
async function resolveFromAccount(context: McpToolContext, from?: string) {
  let emailAccountId = context.emailAccountId;
  let alias: SendAsAlias | undefined;

  if (from) {
    if (!from.includes("@")) {
      throw new Error(
        `Invalid 'from' parameter: "${from}". The 'from' must be a valid email address. ` +
          `Available accounts: ${await listAccountEmails(getCallerUserId(context))}`,
      );
    }

    const fromAccount = await prisma.emailAccount.findFirst({
      where: {
        ...accessibleEmailAccountWhere(getCallerUserId(context)),
        email: from,
      },
      select: { id: true },
    });

    const aliasMatch = fromAccount
      ? undefined
      : await findSendAsAlias(getCallerUserId(context), from);
    const accountId = fromAccount?.id ?? aliasMatch?.emailAccountId;

    if (!accountId) {
      throw new Error(
        `Email account '${from}' not found. ` +
          `You must use one of your configured accounts: ${await listAccountEmails(getCallerUserId(context))}`,
      );
    }

    emailAccountId = accountId;
    alias = aliasMatch?.alias;
    logger.trace("Using specified email account", { from, emailAccountId });
  }

  const emailAccount = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    include: { account: true },
  });

  if (!emailAccount) throw new Error("Email account not found");

  return { emailAccount, alias };
}

async function findSendAsAlias(userId: string, address: string) {
  const emailAccounts = await prisma.emailAccount.findMany({
    where: accessibleEmailAccountWhere(userId),
    include: { account: true },
    orderBy: { createdAt: "asc" },
  });
  const aliases = await Promise.all(emailAccounts.map(getSendAsAliases));
  const wanted = address.toLowerCase();

  for (const [index, accountAliases] of aliases.entries()) {
    const alias = accountAliases.find(
      ({ email }) => email.toLowerCase() === wanted,
    );
    if (alias) return { emailAccountId: emailAccounts[index].id, alias };
  }
}

async function findAccessibleEmailAccount(
  context: McpToolContext,
  accountId: string,
) {
  const emailAccount = await prisma.emailAccount.findFirst({
    where: {
      id: accountId,
      ...accessibleEmailAccountWhere(getCallerUserId(context)),
    },
    include: { account: true },
  });

  if (!emailAccount) {
    throw new Error(`Email account ${accountId} not found`);
  }

  return emailAccount;
}

/**
 * Verified, non-primary Gmail send-as addresses. A failing mailbox yields none,
 * so it can't break lookups for the others.
 */
async function getSendAsAliases(
  emailAccount: Awaited<ReturnType<typeof findAccessibleEmailAccount>>,
): Promise<SendAsAlias[]> {
  if (!isGoogleProvider(emailAccount.account?.provider)) return [];

  try {
    const gmail = await getGmailClientForAccount(emailAccount);
    const sendAs = await getGmailSignatures(gmail);

    return sendAs
      .filter((entry) => entry.isVerified && !entry.isPrimary)
      .map(({ email, displayName }) => ({ email, displayName }));
  } catch (error) {
    logger.warn("Could not list send-as aliases", {
      emailAccountId: emailAccount.id,
      error,
    });
    return [];
  }
}

function getGmailClientForAccount(
  emailAccount: Awaited<ReturnType<typeof findAccessibleEmailAccount>>,
) {
  return getGmailClientWithRefresh({
    accessToken: emailAccount.account?.access_token,
    refreshToken: emailAccount.account?.refresh_token,
    expiresAt: emailAccount.account?.expires_at
      ? new Date(emailAccount.account.expires_at).getTime()
      : null,
    emailAccountId: emailAccount.id,
    logger,
  });
}

/**
 * Message ids are account-specific. An explicit account is final; otherwise
 * try the bound account, then every other account the caller can access.
 */
async function withAccountFallback<T>(
  context: McpToolContext,
  explicitAccountId: string | undefined,
  fetchFromAccount: (accountId: string) => Promise<T>,
  notFoundMessage: (accountCount: number) => string,
): Promise<T> {
  const targetAccountId = explicitAccountId || context.emailAccountId;

  try {
    return await fetchFromAccount(targetAccountId);
  } catch (error) {
    if (explicitAccountId) throw error;

    logger.info("Not found in default account, trying all linked accounts", {
      userId: context.userId,
      defaultAccountId: targetAccountId,
    });

    const allAccounts = await prisma.emailAccount.findMany({
      where: {
        ...accessibleEmailAccountWhere(getCallerUserId(context)),
        id: { not: targetAccountId },
      },
    });

    for (const account of allAccounts) {
      try {
        return await fetchFromAccount(account.id);
      } catch {}
    }

    throw new Error(notFoundMessage(allAccounts.length + 1));
  }
}

async function findGmailAttachment(
  context: McpToolContext,
  accountId: string,
  params: { messageId: string; attachmentId: string },
) {
  const emailAccount = await findAccessibleEmailAccount(context, accountId);

  if (!isGoogleProvider(emailAccount.account?.provider)) {
    throw new Error(
      `get_attachment supports Gmail accounts only; account ${accountId} uses ${emailAccount.account?.provider || "an unknown provider"}.`,
    );
  }

  const gmail = await getGmailClientForAccount(emailAccount);
  // Also proves the message lives in this account before any download.
  const attachments = await listGmailAttachments(params.messageId, gmail);
  const attachment = matchGmailAttachment(attachments, params.attachmentId);

  return { gmail, attachments, attachment };
}

/** Find the mailbox holding the message and check the advertised size. */
async function resolveGmailAttachment(
  context: McpToolContext,
  toolName: string,
  params: { messageId: string; attachmentId: string; emailAccountId?: string },
) {
  if (!params.messageId || !params.attachmentId) {
    throw new Error("messageId and attachmentId are required");
  }

  logger.info(`MCP tool: ${toolName}`, {
    userId: context.userId,
    requestedAccountId: params.emailAccountId,
    messageId: params.messageId,
  });

  const found = await withAccountFallback(
    context,
    params.emailAccountId,
    async (accountId) => ({
      accountId,
      ...(await findGmailAttachment(context, accountId, params)),
    }),
    (accountCount) =>
      `Message "${params.messageId}" not found in any of your ${accountCount} linked email accounts (get_attachment supports Gmail accounts only).`,
  );

  // Check the advertised size first so an oversized file is never downloaded.
  if (found.attachment) assertAttachmentSize(found.attachment.size);

  return found;
}

async function listAccountEmails(userId: string) {
  const accounts = await prisma.emailAccount.findMany({
    where: accessibleEmailAccountWhere(userId),
    select: { email: true },
  });
  return accounts.map((a) => a.email).join(", ");
}
