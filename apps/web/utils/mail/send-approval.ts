import "server-only";
import { createHash } from "node:crypto";
import { type DharaHILDecision, dharahilClient } from "@/utils/dharahil/client";
import { canonicalJson, paramsHash } from "@/utils/dharahil/params-hash";
import { createScopedLogger } from "@/utils/logger";
import { actionSummary, displayNameOf } from "@/utils/dharahil/card-summary";
import { emailCardArgs } from "@/utils/dharahil/mask";
import { isApprovalGateRequired } from "@/utils/dharahil/required";
import {
  extractEmailAddress,
  extractEmailAddresses,
  splitRecipientList,
} from "@/utils/email";
import { SafeError } from "@/utils/error";
import prisma from "@/utils/prisma";
import { redis } from "@/utils/redis";
import { isEmailProviderRateLimitError } from "@/utils/email/is-provider-rate-limit-error";
import { env } from "@/env";
import {
  approvalViewId,
  holdApprovalFiles,
} from "@/utils/mail/approval-attachments";
import {
  type AttachmentInfo,
  AttachmentsTooLargeError,
  hashAttachments,
  mailboxAttachmentInfo,
  payloadAttachments,
} from "@/utils/mail/attachment-info";
import { textToHtmlParagraphs } from "@/utils/string";
import {
  type CardBody,
  cardBodyFromHtml,
  hasHiddenText,
  rebuildHtmlWithEditedBody,
} from "@/utils/mail/card-body";
import { scheduleEmailBody } from "@/utils/actions/scheduled-email.validation";
import { MAIL_MUTATION_RETRY_WINDOW_MS } from "@/utils/email/send-operation-policy";
import type { SendEmailBody } from "@/utils/types/mail";
import type { DraftAttachment, EmailProvider } from "@/utils/email/types";

const logger = createScopedLogger("send-approval");

/**
 * The single approval gate every outbound send must pass.
 *
 * This exists as one choke point rather than an `if` at each call site because
 * the per-site version already failed: `sendEmailWithHtml` carried the gate and
 * a comment claiming it covered "ALL email sends", while `replyToEmail`,
 * `forwardEmail` and `sendDraft` were added later calling the provider send API
 * directly, with no gate at all. A rule action could reply or forward with no
 * human anywhere in the loop.
 *
 * Adding a new send path without calling this is now a visible omission rather
 * than a silent one — there is no second copy of the logic to drift from.
 */
export type SendApprovalRequest = {
  /** Operation name shown to the reviewer, e.g. "send_email", "reply_email". */
  operation: string;
  /** Looked up from the account when the caller does not know it. */
  provider?: "gmail" | "outlook";
  /** Mailbox the send goes out of; the reviewer is shown its address. */
  emailAccountId?: string;
  to: string;
  /** Explicit sender (an alias); defaults to the mailbox address. */
  from?: string;
  cc?: string;
  bcc?: string;
  replyTo?: string;
  subject?: string;
  /** Plain-text body, shown in full so the reviewer approves what is sent. */
  bodyText?: string;
  /**
   * The HTML that will be sent. Takes precedence over bodyText: the card shows
   * the authored part as Markdown and keeps the signature and quote intact.
   */
  bodyHtml?: string;
  /** Files this send carries (payload or mailbox draft). */
  attachments?: AttachmentInfo[];
  /**
   * Files a forward copies from its (immutable) source message. A function
   * when listing them costs a provider call that may not be needed.
   */
  forwardedAttachments?: AttachmentInfo[] | (() => Promise<AttachmentInfo[]>);
  threadId?: string;
  isReply?: boolean;
  /**
   * Provider ids and threading headers the send uses but the card does not
   * show. Only hashed.
   */
  sourceRef?: unknown;
  /** When a scheduled email goes out, so the reviewer approves the time too. */
  sendAt?: string;
  /**
   * Durable id of the operation. With the content hash it becomes the
   * gateway's idempotency key, so a retry while the card is open joins that
   * card instead of raising a second one.
   */
  operationId?: string;
  /** Proof this exact send was approved before it was committed. */
  approval?: SendApproval;
};

/**
 * What the reviewer changed on the card. Only recipients, subject and body
 * can change; the caller sends with these values instead of its own.
 */
export type SendEdits = {
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  bodyText?: string;
  /** The full HTML to send: edited body, original signature and quote. */
  bodyHtml?: string;
};

/**
 * Proof that a human approved one operation before it was committed (or that
 * no gate is configured). Only this module creates one, and it is checked by
 * object identity, so no request body, tool argument or JSON payload can forge
 * it: there is no bypass flag to set. It is bound to the recipients, subject
 * and attached bytes that were approved, so it cannot carry a different email.
 */
export type SendApproval = {
  readonly emailAccountId: string;
  readonly operationId: string;
  readonly fingerprint: string;
  /** Approved without file hashes, so only file names can be compared. */
  readonly namesOnly: boolean;
  /** Hash of the forwarded files' keys, when they were recorded. */
  readonly forwarded?: string;
};

/** What a provider send function needs to call the gate. */
export type SendGate = {
  emailAccountId?: string;
  approval?: SendApproval;
  /** Stable id for sends with no durable operation, such as rule actions. */
  operationId?: string;
};

/** A human said no, or the gate could not ask. Nothing was sent. */
export class SendNotApprovedError extends SafeError {
  /** Set only when a human decided; unset for outages and other refusals. */
  readonly decision?: "REJECTED" | "REVISE_REQUESTED" | "EXPIRED";

  constructor(
    safeMessage?: string,
    decision?: "REJECTED" | "REVISE_REQUESTED" | "EXPIRED",
  ) {
    super(safeMessage);
    this.decision = decision;
  }
}

const issuedApprovals = new WeakSet<SendApproval>();

// Longest wait for a card; replaced by the card's own expiry once known.
const OPEN_CARD_MAX_SECONDS = 75 * 60;
// The gateway has no size limit on tool args; this bounds each card field.
// Above it the send is refused, since the card can't show it in full.
const CARD_BODY_MAX_CHARS = 100_000;
// The gateway rejects metadata values over 500 characters.
const METADATA_VALUE_MAX_CHARS = 500;
const EDITABLE_FIELDS = ["to", "cc", "bcc", "subject", "body"] as const;
// How the dashboard renders a tool arg; only markdown keeps line breaks.
const CARD_FIELD_TYPES: Record<string, string> = {
  attachments_link: "url",
  body: "markdown",
  notices: "markdown",
  signature: "markdown",
  quoted_history: "markdown",
  attachments: "json",
  forwardedAttachments: "json",
};

export async function requireSendApproval(
  request: SendApprovalRequest,
): Promise<SendEdits> {
  if (!gateRequired()) return {};

  if (isIssuedApproval(request.approval, request.emailAccountId)) {
    const checked = await compareWithApproval(request, request.approval);
    if (checked.matches) {
      logger.info("DharaHIL: send was approved before it was committed", {
        operation: request.operation,
        operationId: request.approval.operationId,
      });
      return {};
    }
    logger.warn("DharaHIL: approved send changed before it went out; asking", {
      operation: request.operation,
      operationId: request.approval.operationId,
    });
    return (await askReviewer(checked.request)).edits;
  }

  return (await askReviewer(request)).edits;
}

/**
 * Asks once per operation, before the operation or schedule is committed.
 *
 * The decision (and any edits) is remembered against the operation id and the
 * payload hash, so a retry of the same approved operation (after a provider
 * error deleted its send record, say) sends the approved version with no
 * second card. The same id carrying a different email asks again once the
 * first card is resolved; while it is still open the gateway refuses the
 * second one (409), which is reported as "approval unavailable".
 */
export async function approveSendOperation({
  payloadHash,
  loadAttachments,
  ...request
}: SendApprovalRequest & {
  emailAccountId: string;
  operationId: string;
  payloadHash: string;
  /** Reads the files for the card, only when a card is actually raised. */
  loadAttachments?: () => Promise<{
    attachments: AttachmentInfo[];
    forwardedAttachments?: AttachmentInfo[];
  }>;
}): Promise<{
  approval: SendApproval;
  edits: SendEdits;
  attachments: AttachmentInfo[];
  forwardedAttachments?: AttachmentInfo[];
}> {
  const approve = ({ edits, attachments, forwardedAttachments }: Approved) => ({
    approval: issueApproval(
      request.emailAccountId,
      request.operationId,
      { ...request, ...edits },
      attachments,
      forwardedAttachments,
    ),
    edits,
    attachments,
    forwardedAttachments,
  });
  if (!gateRequired())
    return approve({ edits: {}, attachments: request.attachments ?? [] });

  const remembered = await recallSendApproval(
    request.emailAccountId,
    request.operationId,
    payloadHash,
  );
  if (remembered) {
    logger.info("DharaHIL: operation already approved", {
      operation: request.operation,
      operationId: request.operationId,
    });
    return approve(remembered);
  }

  const files = loadAttachments ? await loadAttachments() : {};
  const asked = await askReviewer({ ...request, ...files });
  await rememberApproval(
    approvalMemoKey(request.emailAccountId, request.operationId, payloadHash),
    asked,
  );
  return approve(asked);
}

/** The edits a remembered approval carried, or null if none is remembered. */
export async function recallSendApproval(
  emailAccountId: string,
  operationId: string,
  payloadHash: string,
): Promise<Approved | null> {
  if (!gateRequired()) return null;
  try {
    const value = await redis.get<Approved | string>(
      approvalMemoKey(emailAccountId, operationId, payloadHash),
    );
    if (value === null || value === undefined) return null;
    const memo = typeof value === "string" ? JSON.parse(value) : value;
    return {
      edits: memo.edits ?? {},
      attachments: memo.attachments ?? [],
      forwardedAttachments: memo.forwardedAttachments,
    };
  } catch (error) {
    // A lost memo costs one extra card, never a skipped one.
    logger.warn("Could not read the approval memo; asking again", { error });
    return null;
  }
}

/**
 * Records an approval under a second payload hash, so the edited payload that
 * was stored can find it too.
 */
export async function rememberApprovedPayload(
  emailAccountId: string,
  operationId: string,
  payloadHash: string,
  memo: Approved,
) {
  await rememberApproval(
    approvalMemoKey(emailAccountId, operationId, payloadHash),
    memo,
  );
}

/**
 * A scheduled or undo-held email was approved when it was scheduled, and its
 * row stores the exact payload the human approved. Sending that payload needs
 * no second card at send time, so nobody is asked at 3 am.
 *
 * Only a row that is being sent right now and carries this exact email
 * counts, so a direct send that reuses a scheduled email's id with different
 * content is still asked.
 */
export async function approvalFromScheduledEmail({
  emailAccountId,
  mutationId,
  threadId,
  email,
}: {
  emailAccountId: string;
  mutationId: string;
  threadId: string | null;
  email: SendEmailBody;
}): Promise<SendApproval | null> {
  const row = await prisma.scheduledEmail.findUnique({
    where: {
      emailAccountId_clientMutationId: {
        emailAccountId,
        clientMutationId: mutationId,
      },
    },
    select: { status: true, payload: true, threadId: true, payloadHash: true },
  });
  if (row?.status !== "PROCESSING") return null;

  const scheduled = scheduleEmailBody.safeParse(row.payload);
  if (!scheduled.success) return null;
  if (row.threadId !== threadId) return null;
  if (JSON.stringify(scheduled.data.email) !== JSON.stringify(email))
    return null;

  // A draft's files are not in the payload; the memo holds the approved list.
  const memo = await recallSendApproval(
    emailAccountId,
    mutationId,
    row.payloadHash,
  );
  let attachments = memo?.attachments ?? [];
  // Nothing recorded, or recorded without hashes: the stored payload is the
  // approved record. A mailbox draft's files aren't in it, so those stay.
  // ponytail: drop the unhashed case once rows from before hashing are sent.
  if (
    !attachments.length ||
    (!email.providerDraftId && attachments.some((file) => !file.sha256))
  )
    attachments = await readFiles(payloadAttachments(email));
  return issueApproval(
    emailAccountId,
    mutationId,
    email,
    attachments,
    memo?.forwardedAttachments,
  );
}

/** The email with the reviewer's edits applied. */
export function applySendEdits<
  T extends {
    to: string;
    cc?: string;
    bcc?: string;
    subject: string;
    messageHtml: string;
  },
>(email: T, edits: SendEdits): T {
  return {
    ...email,
    ...(edits.to !== undefined && { to: edits.to }),
    ...(edits.cc !== undefined && { cc: edits.cc }),
    ...(edits.bcc !== undefined && { bcc: edits.bcc }),
    ...(edits.subject !== undefined && { subject: edits.subject }),
    ...(editedHtml(edits) !== undefined && {
      messageHtml: editedHtml(edits),
    }),
  };
}

export function hasSendEdits(edits: SendEdits) {
  return Object.keys(edits).length > 0;
}

export type DraftSnapshot = {
  to: string;
  from?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  bodyText?: string;
  bodyHtml?: string;
  attachments: AttachmentInfo[];
  threadId?: string;
  isReply?: boolean;
  /**
   * Changes whenever the provider rewrites the draft (Gmail: the draft's message
   * id; Outlook: its attachment ids), so a same-name, same-size file swap is
   * caught. Part of the before/after comparison only; never shown on the card.
   */
  version?: string;
};

/**
 * Gate a mailbox-draft send, which sends whatever the draft holds when the
 * provider is called, not what the card showed.
 *
 * The draft is read for the card, read again after the decision, and refused
 * if anything changed in between (the user, an AI refresh or an MCP edit may
 * touch it while the card is open). Edits from the card are written to the
 * draft before it is sent; its files go out unchanged.
 */
export async function approveDraftSend({
  provider,
  draftId,
  gate,
  read,
  update,
}: {
  provider: "gmail" | "outlook";
  /** Two drafts with the same content must not share a card. */
  draftId: string;
  gate: SendGate;
  read: () => Promise<DraftSnapshot>;
  /**
   * Writes the card's edits. `approvedVersion` is the draft version the
   * reviewer saw; a provider that rewrites the whole draft must refuse if the
   * draft is no longer that version.
   */
  update?: (
    changes: {
      to?: string;
      cc?: string;
      bcc?: string;
      subject?: string;
      messageHtml?: string;
    },
    approvedVersion?: string,
  ) => Promise<void>;
}): Promise<DraftSnapshot | null> {
  // No gate, no extra draft reads: the send behaves exactly as before.
  if (!gateRequired()) return null;
  const before = await read();
  const { version: _version, ...shown } = before;
  const edits = await requireSendApproval({
    operation: "send_draft",
    provider,
    ...gate,
    ...shown,
    sourceRef: { draftId },
  });
  const after = await read();
  // Not the files: a rewrite changes the version, and they were hashed once.
  if (draftText(after) !== draftText(before))
    throw new SendNotApprovedError(
      "Email not sent: the draft changed while it was waiting for approval. Send it again to approve the new version.",
    );

  if (!hasSendEdits(edits)) return before;
  if (!update)
    throw new SendNotApprovedError(
      "Email not sent: this draft can't take edits from the approval card. Edit it in Inbox and send it again.",
    );
  await update(
    {
      to: edits.to,
      cc: edits.cc,
      bcc: edits.bcc,
      subject: edits.subject,
      messageHtml: editedHtml(edits),
    },
    before.version,
  );
  // Outlook patches in place, so its files (the version) must be unchanged.
  // A Gmail rewrite makes a new message id and checks the version itself.
  if (provider === "outlook" && (await read()).version !== before.version)
    throw new SendNotApprovedError(
      "Email not sent: the draft changed while it was waiting for approval. Send it again to approve the new version.",
    );
  return before;
}

/**
 * Recipients, subject and attached bytes: what an approval is bound to.
 *
 * ponytail: the body is not part of it, because the provider sees it in a
 * different form (open-tracking pixel, draft rewrite). The durable payload
 * hash and the stored schedule row bind the body instead.
 */
function sendFingerprint(
  request: {
    to: string;
    cc?: string;
    bcc?: string;
    subject?: string;
    attachments?: AttachmentInfo[];
  },
  namesOnly: boolean,
) {
  const addresses = (value?: string) =>
    extractEmailAddresses(value ?? "")
      .map((address) => address.toLowerCase())
      .sort();
  const files = request.attachments ?? [];
  return hashOf([
    addresses(request.to),
    addresses(request.cc),
    addresses(request.bcc),
    (request.subject ?? "").trim(),
    namesOnly ? files.map((file) => file.filename).sort() : fileKeys(files),
  ]);
}

function fileKeys(files: AttachmentInfo[]) {
  return files
    .map(({ filename, sha256, unopenable }) =>
      JSON.stringify([
        filename,
        sha256 ?? `${unopenable?.type}:${unopenable?.id}`,
      ]),
    )
    .sort();
}

// Files are hashed here and handed on, so nothing is read twice.
async function compareWithApproval(
  request: SendApprovalRequest,
  approval: SendApproval,
) {
  // The approved mail must be retried after a rate limit, not refused.
  const throwIfRateLimited = (error: unknown) => {
    const provider = request.provider === "outlook" ? "microsoft" : "google";
    if (isEmailProviderRateLimitError({ error, provider })) throw error;
  };
  const attachments = approval.namesOnly
    ? (request.attachments ?? [])
    : await hashAttachments(request.attachments ?? []).catch((error) => {
        throwIfRateLimited(error);
        throw unreadableFiles(error);
      });
  let forwarded: AttachmentInfo[] | undefined;
  if (approval.forwarded !== undefined) {
    try {
      forwarded = await hashAttachments(await listForwarded(request));
    } catch (error) {
      throwIfRateLimited(error);
      // The source message does not change, so this must not stop the send.
      logger.warn("Could not re-check the forwarded files", {
        operation: request.operation,
        ...errorCodes(error),
      });
    }
  }
  return {
    matches:
      approval.fingerprint ===
        sendFingerprint({ ...request, attachments }, approval.namesOnly) &&
      (!forwarded || approval.forwarded === hashOf(fileKeys(forwarded))),
    request: {
      ...request,
      attachments,
      ...(forwarded && { forwardedAttachments: forwarded }),
    },
  };
}

async function listForwarded({ forwardedAttachments }: SendApprovalRequest) {
  return typeof forwardedAttachments === "function"
    ? forwardedAttachments()
    : (forwardedAttachments ?? []);
}

async function readFiles(files: AttachmentInfo[]) {
  try {
    return await hashAttachments(files);
  } catch (error) {
    throw unreadableFiles(error);
  }
}

// The reviewer must see the files; without them there is no card.
function unreadableFiles(error: unknown) {
  if (!(error instanceof AttachmentsTooLargeError))
    logger.warn("Could not read attachments for approval", errorCodes(error));
  return new SendNotApprovedError(
    error instanceof AttachmentsTooLargeError
      ? error.message
      : "Email not sent: its attachments could not be read for approval. Try again.",
  );
}

// Never the message: it can name a file.
function errorCodes(error: unknown) {
  const { status, statusCode, code } = (error ?? {}) as Record<string, unknown>;
  return { status: status ?? statusCode, code };
}

// What may leave the process: the loader and internal fields are removed.
function cardFile({
  load: _load,
  mailbox: _mailbox,
  detectedType: _detectedType,
  ...file
}: AttachmentInfo) {
  return file;
}

// The dashboard shows only hinted fields, so every argument is listed.
function cardHints(toolArgs: Record<string, unknown>) {
  return {
    sections: [
      {
        label: "Email",
        fields: Object.keys(toolArgs).map((key) => ({
          key,
          label: key === "attachments_link" ? "View attachments" : key,
          type: CARD_FIELD_TYPES[key] ?? "text",
        })),
      },
    ],
  };
}

async function askReviewer(request: SendApprovalRequest): Promise<Approved> {
  const { operation, to, subject, emailAccountId } = request;
  const listed = await listForwarded(request).catch((error) => {
    throw unreadableFiles(error);
  });
  const files = await readFiles([...(request.attachments ?? []), ...listed]);
  const attachments = files.slice(0, request.attachments?.length ?? 0);
  const forwardedAttachments = files.slice(attachments.length);

  const mailbox = await getMailbox(request.emailAccountId);
  const mailboxEmail = mailbox?.email ?? null;
  const provider = request.provider ?? mailbox?.provider ?? "unknown";
  const from = request.from ?? mailboxEmail ?? "unknown";
  const sendsAsAlias =
    !!request.from &&
    !!mailboxEmail &&
    extractEmailAddress(request.from).toLowerCase() !==
      mailboxEmail.toLowerCase();

  logger.info("DharaHIL: requesting approval for outbound send", {
    operation,
    provider,
    operationId: request.operationId,
  });
  logger.trace("DharaHIL: send details", { to, subject });

  const external = isExternalDomain(to);
  const card: CardBody =
    request.bodyHtml !== undefined
      ? cardBodyFromHtml(request.bodyHtml)
      : { body: request.bodyText ?? "" };
  const body = card.body;
  // A cut field would let the reviewer approve text they never saw, so an
  // email too long for the card is not sent at all.
  if (
    [body, card.signature, card.quotedHistory, card.notices].some(
      (field) => (field?.length ?? 0) > CARD_BODY_MAX_CHARS,
    )
  )
    throw new SendNotApprovedError(
      "Email not sent: it is too long to show in full on the approval card (over 100,000 characters in the body, signature, quoted messages or notices).",
    );

  const beforeLink = {
    from,
    mailbox: sendsAsAlias ? mailboxEmail : undefined,
    to,
    cc: request.cc,
    bcc: request.bcc,
    replyTo: request.replyTo,
    subject,
    body,
    // Right after the body: Slack shows only the first six long fields.
    ...(card.notices && { notices: card.notices }),
    ...(attachments.length && { attachments: attachments.map(cardFile) }),
    ...(forwardedAttachments.length && {
      forwardedAttachments: forwardedAttachments.map(cardFile),
    }),
  };
  // After the files: Slack shows only the first six long fields, and the
  // files must never be the ones cut.
  const afterLink = {
    ...(card.signature && { signature: card.signature }),
    ...(card.quotedHistory && { quoted_history: card.quotedHistory }),
    isReply: !!request.isReply,
    ...(request.sendAt && { sendAt: request.sendAt }),
  };
  // What goes out but is not on the card as it is. The files are in the args
  // with their own hashes.
  const executedHash = paramsHash({
    emailAccountId,
    from: request.from,
    to,
    cc: request.cc,
    bcc: request.bcc,
    replyTo: request.replyTo,
    subject,
    bodyText: request.bodyText,
    bodyHtml: request.bodyHtml,
    threadId: request.threadId,
    sourceRef: request.sourceRef,
    isReply: request.isReply,
    sendAt: request.sendAt,
  });
  // Content goes into the key, so two different emails never share a card.
  // The link is derived from it, so it stays out.
  const contentHash = hashOf({ ...beforeLink, ...afterLink, executedHash });
  const viewId =
    files.length && emailAccountId
      ? approvalViewId(emailAccountId, request.operationId, contentHash)
      : undefined;
  const toolArgs = {
    ...beforeLink,
    ...(viewId && {
      attachments_link: `${env.NEXT_PUBLIC_BASE_URL}/approval-files/${viewId}`,
    }),
    ...afterLink,
    paramsHash: executedHash,
  };
  const cardArgs = emailCardArgs(toolArgs);

  const openCard = await holdOpenCard(request, contentHash);
  let release: ReturnType<typeof holdApprovalFiles> | undefined;
  let decision: DharaHILDecision;
  try {
    release =
      viewId && emailAccountId
        ? holdApprovalFiles(viewId, {
            emailAccountId,
            to,
            cc: request.cc,
            bcc: request.bcc,
            subject,
            files,
          })
        : undefined;
    decision = await dharahilClient.runApprovalLoop({
      toolName: operation,
      toolArgs,
      cardArgs,
      ...(viewId && { displayHints: cardHints(toolArgs) }),
      ...(openCard && { onDeadline: openCard.expireAt }),
      context: {
        agentId: `inbox-${provider}-provider`,
        runId:
          request.operationId ||
          request.threadId ||
          `${operation}_${Date.now()}`,
        // Never a timestamp: a retry must reuse its card.
        gateRunId:
          request.operationId ||
          request.threadId ||
          `send_${createHash("sha256").update(canonicalJson(toolArgs)).digest("hex").slice(0, 16)}`,
        stepId: operation,
        contextSummary: actionSummary({
          action: sendAction(operation, !!request.isReply),
          name: displayNameOf(splitRecipientList(to)[0] ?? ""),
        }),
        riskLevel: external ? "HIGH" : "MEDIUM",
        tags: [
          "email",
          provider,
          operation,
          external ? "external" : "internal",
        ],
        idempotencyKey: request.operationId
          ? `inbox_${request.emailAccountId}_${request.operationId}_${contentHash}`
          : `${provider}_${operation}_${contentHash}_${Date.now()}`,
        metadata: boundedMetadata({
          provider,
          operation,
          from,
          to,
          subject: subject ?? "",
          is_reply: request.isReply ? "true" : "false",
        }),
      },
    });
  } finally {
    release?.();
    await openCard?.release();
  }

  if (!dharahilClient.shouldProceed(decision)) {
    throw new SendNotApprovedError(
      notApprovedMessage(decision),
      humanDecision(decision),
    );
  }

  const { bodyHtml } = request;
  const edits = editsFrom(
    toolArgs,
    cardArgs,
    decision,
    bodyHtml === undefined
      ? undefined
      : (markdown) => {
          const html = rebuildHtmlWithEditedBody(bodyHtml, markdown);
          if (html !== null) return html;
          throw new SendNotApprovedError(
            hasHiddenText(bodyHtml)
              ? "Email not sent: this email contains text hidden from the reader (shown on the card as [hidden in the email: …]); edit it in Inbox and resend."
              : "Email not sent: this email has tables or styled blocks; edit it in Inbox and resend.",
          );
        },
  );

  logger.info("DharaHIL: outbound send approved", {
    operation,
    action: decision.action,
    edited: Object.keys(edits),
  });
  return { edits, attachments, forwardedAttachments };
}

/**
 * One open card for each operation. The gate would open a second card for
 * changed content, so a different email for the same operation is refused
 * while the first one waits.
 */
async function holdOpenCard(
  { emailAccountId, operationId }: SendApprovalRequest,
  contentHash: string,
) {
  if (env.DHARAHIL_GATE_TRANSPORT !== "on") return;
  if (!emailAccountId || !operationId) return;

  const key = `approval-open:${emailAccountId}:${operationId}`;
  const unavailable = () =>
    new SendNotApprovedError(notApprovedMessage({ action: "ERROR" }));
  let held: string | null;
  try {
    held = await redis.set(key, contentHash, {
      ex: OPEN_CARD_MAX_SECONDS,
      nx: true,
      get: true,
    });
  } catch (error) {
    logger.warn("Could not mark the approval card as open", { error });
    throw unavailable();
  }
  if (held !== null && held !== contentHash) throw unavailable();

  return {
    async expireAt(deadline: number) {
      const seconds = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
      await redis.expire(key, seconds).catch((error) => {
        logger.warn("Could not set the open approval card expiry", { error });
      });
    },
    async release() {
      await redis.del(key).catch((error) => {
        logger.warn("Could not clear the open approval card", { error });
      });
    },
  };
}

function editsFrom(
  proposed: Record<string, unknown>,
  card: Record<string, string>,
  decision: DharaHILDecision,
  /** Turns the edited Markdown back into the full HTML, for HTML cards. */
  rebuildHtml?: (markdown: string) => string,
): SendEdits {
  const approved = decision.approvedArgs;
  if (!approved) return {};

  // The gateway stores args as JSONB, which reorders object keys, so values
  // are compared structurally: key order ignored, array order kept.
  const changed = (key: string) =>
    key === "body"
      ? comparableBody(approved.body) !== comparableBody(proposed.body)
      : canonicalJson(approved[key]) !== canonicalJson(proposed[key]);

  // A value copied off the masked card must never be sent as the real one.
  const masked = EDITABLE_FIELDS.some((key) => {
    const value = approved[key];
    if (typeof value !== "string" || !changed(key)) return false;
    if (value.trim() === card[key]?.trim()) return true;
    return (
      (key === "to" || key === "cc" || key === "bcc") && value.includes("***@")
    );
  });
  if (masked)
    throw new SendNotApprovedError(
      "Email not sent: edit recipients and body on the dashboard, not the masked card.",
    );

  if (changed("from") || changed("mailbox"))
    throw new SendNotApprovedError(
      "Email not sent: the sender can't be changed on the approval card.",
    );
  if (changed("notices"))
    throw new SendNotApprovedError(
      "Email not sent: the notices on the card can't be edited.",
    );
  if (changed("signature") || changed("quoted_history"))
    throw new SendNotApprovedError(
      "Email not sent: the signature and quoted messages can't be edited on the card.",
    );
  const other = Object.keys({ ...proposed, ...approved }).filter(
    (key) =>
      !(EDITABLE_FIELDS as readonly string[]).includes(key) &&
      key !== "from" &&
      key !== "mailbox" &&
      changed(key),
  );
  if (other.length)
    throw new SendNotApprovedError(
      `Email not sent: only recipients, subject and body can be edited on the approval card (changed: ${other.join(", ")}).`,
    );

  const edits: SendEdits = {};
  for (const key of EDITABLE_FIELDS) {
    if (!changed(key)) continue;
    const value = approved[key];
    if (value !== undefined && value !== null && typeof value !== "string")
      throw new SendNotApprovedError(
        `Email not sent: the edited ${key} is not text.`,
      );
    const text = typeof value === "string" ? value : "";
    if (key !== "body") edits[key] = text;
    else if (rebuildHtml) edits.bodyHtml = rebuildHtml(text);
    else edits.bodyText = text;
  }
  // An edited recipient list that parses to nothing must never fall back to
  // the original recipients. An emptied cc/bcc is a deliberate removal.
  for (const key of ["to", "cc", "bcc"] as const) {
    const value = edits[key];
    if (value === undefined) continue;
    if (key !== "to" && value.trim() === "") continue;
    if (!extractEmailAddresses(value).length)
      throw new SendNotApprovedError(
        `Email not sent: the edited ${key} has no valid email address.`,
      );
  }
  return edits;
}

function sendAction(operation: string, isReply: boolean) {
  if (operation === "send_draft")
    return isReply ? "Send reviewed draft (reply)" : "Send reviewed draft";
  if (operation === "forward_email") return "Forward email";
  if (isReply || operation.startsWith("reply")) return "Send reply";
  return "Send new email";
}

function editedHtml(edits: SendEdits) {
  if (edits.bodyHtml !== undefined) return edits.bodyHtml;
  if (edits.bodyText !== undefined) return textToHtmlParagraphs(edits.bodyText);
}

function humanDecision(
  decision: DharaHILDecision,
): SendNotApprovedError["decision"] {
  switch (decision.action) {
    case "REJECTED":
    case "DENY":
      return "REJECTED";
    case "REVISE_REQUESTED":
    case "EXPIRED":
      return decision.action;
    default:
      return;
  }
}

function notApprovedMessage(decision: DharaHILDecision) {
  switch (decision.action) {
    case "REJECTED":
    case "DENY":
      return `Email sending denied by human reviewer${decision.reason ? `: ${decision.reason}` : ""}`;
    case "REVISE_REQUESTED":
      return `Email revision requested: ${decision.revise_input || "No specific instructions provided"}`;
    case "EXPIRED":
      return "Email not sent: nobody approved it before the request expired.";
    default:
      return "Email not sent: the approval service is unavailable. Nothing was sent; try again.";
  }
}

function gateRequired() {
  try {
    return isApprovalGateRequired();
  } catch (error) {
    throw new SendNotApprovedError(
      error instanceof Error ? error.message : "Approval is not configured.",
    );
  }
}

function issueApproval(
  emailAccountId: string,
  operationId: string,
  email: Parameters<typeof sendFingerprint>[0],
  attachments: AttachmentInfo[],
  forwarded?: AttachmentInfo[],
): SendApproval {
  // Approved before this release, without hashes: only names can be compared.
  const namesOnly = attachments.some(
    (file) => !file.sha256 && !file.unopenable,
  );
  const approval = Object.freeze({
    emailAccountId,
    operationId,
    namesOnly,
    fingerprint: sendFingerprint({ ...email, attachments }, namesOnly),
    forwarded: forwarded && hashOf(fileKeys(forwarded)),
  });
  issuedApprovals.add(approval);
  return approval;
}

function isIssuedApproval(
  approval: SendApproval | undefined,
  emailAccountId: string | undefined,
): approval is SendApproval {
  return (
    !!approval &&
    issuedApprovals.has(approval) &&
    approval.emailAccountId === emailAccountId
  );
}

type Approved = {
  edits: SendEdits;
  attachments: AttachmentInfo[];
  /** Absent in memos from before forwarded files were recorded. */
  forwardedAttachments?: AttachmentInfo[];
};

function approvalMemoKey(
  emailAccountId: string,
  operationId: string,
  payloadHash: string,
) {
  return `send-approval:${emailAccountId}:${operationId}:${payloadHash}`;
}

async function rememberApproval(
  key: string,
  { edits, attachments, forwardedAttachments }: Approved,
) {
  const memo = {
    edits,
    attachments: attachments.map(cardFile),
    forwardedAttachments: forwardedAttachments?.map(cardFile),
  };
  try {
    await redis.set(key, JSON.stringify(memo), {
      ex: Math.ceil(MAIL_MUTATION_RETRY_WINDOW_MS / 1000),
    });
  } catch (error) {
    logger.warn("Could not store the approval memo", { error });
  }
}

function boundedMetadata(metadata: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(metadata).map(([key, value]) => [
      key,
      value.slice(0, METADATA_VALUE_MAX_CHARS),
    ]),
  );
}

// A channel that trims trailing spaces must not turn an untouched body into
// an edit.
function comparableBody(value: unknown) {
  return typeof value === "string"
    ? value.replace(/[ \t]+$/gm, "").trim()
    : canonicalJson(value);
}

function draftText({ attachments: _attachments, ...draft }: DraftSnapshot) {
  return hashOf(draft);
}

function hashOf(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// A failed lookup must not skip the gate: the reviewer is still asked, just
// without a sender they can verify.
async function getMailbox(
  emailAccountId: string | undefined,
): Promise<{ email: string; provider: "gmail" | "outlook" } | null> {
  if (!emailAccountId) return null;
  try {
    const account = await prisma.emailAccount.findUnique({
      where: { id: emailAccountId },
      select: { email: true, account: { select: { provider: true } } },
    });
    if (!account) return null;
    return {
      email: account.email,
      provider: account.account?.provider === "google" ? "gmail" : "outlook",
    };
  } catch (error) {
    logger.warn("Could not look up the sending mailbox for approval", {
      emailAccountId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Domains treated as internal for risk scoring. Moved here from
 * utils/gmail/mail.ts so both providers score the same way.
 */
const INTERNAL_DOMAINS = ["sudiptadhara.in", "localhost"];

export function isExternalDomain(email: string): boolean {
  const domain = email.split("@")[1]?.toLowerCase();

  return !INTERNAL_DOMAINS.some((internal) => domain?.includes(internal));
}

/**
 * The files the card must name. A compose send's files live on its mailbox
 * draft, not in the payload; a forward copies its source message's files,
 * which a forward draft already holds.
 */
export async function attachmentsForCard(
  email: SendEmailBody,
  getEmailProvider: () => Promise<EmailProvider>,
): Promise<{
  attachments: AttachmentInfo[];
  forwardedAttachments?: AttachmentInfo[];
}> {
  const forwardedMessageId = email.providerDraftId
    ? undefined
    : email.replyToEmail?.forwardedMessageId;
  try {
    const draft = email.providerDraftId
      ? await (await getEmailProvider()).getDraftAttachments(
          email.providerDraftId,
        )
      : null;
    const forwarded = forwardedMessageId
      ? await (await getEmailProvider()).getMessageAttachments(
          forwardedMessageId,
        )
      : null;
    const mailboxFiles = async (files: DraftAttachment[]) => {
      if (!files.length) return [];
      const provider = await getEmailProvider();
      return mailboxAttachmentInfo(files, (messageId, attachmentId) =>
        provider.getAttachmentStream(messageId, attachmentId),
      );
    };
    return {
      attachments: [
        ...payloadAttachments(email),
        ...(await mailboxFiles(draft?.attachments ?? [])),
      ],
      ...(forwarded && {
        forwardedAttachments: await mailboxFiles(forwarded),
      }),
    };
  } catch (error) {
    throw unreadableFiles(error);
  }
}
