/**
 * Every send path with files, through the real gate, registry and file route:
 * what the reviewer can open must be what is sent.
 */
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import type { gmail_v1 } from "@googleapis/gmail";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createMockEmailProvider } from "@/utils/__mocks__/email-provider";
import { createScopedLogger } from "@/utils/logger";
import { GET } from "@/app/api/approval-files/[viewId]/[index]/route";
import {
  forwardEmail as gmailForward,
  replyToEmail as gmailReply,
  sendEmailWithHtml as gmailSend,
  sendEmailWithPlainText as gmailSendText,
} from "@/utils/gmail/mail";
import { sendDraft as gmailSendDraft } from "@/utils/gmail/draft";
import {
  getGmailDraftAttachments,
  rewriteGmailDraft,
} from "@/utils/gmail/draft-attachments";
import { getGmailAttachmentStream } from "@/utils/gmail/attachment";
import { listOutlookDraftAttachments } from "@/utils/outlook/draft-attachments";
import { getOutlookAttachmentStream } from "@/utils/outlook/attachment";
import { executeDurableEmailSend } from "@/utils/email/durable-email-send";
import { GmailProvider } from "@/utils/email/google";
import {
  forwardEmail as outlookForward,
  replyToEmail as outlookReply,
  sendEmailWithHtml as outlookSend,
} from "@/utils/outlook/mail";
import { sendDraft as outlookSendDraft } from "@/utils/outlook/draft";
import type { OutlookClient } from "@/utils/outlook/client";
import { type SendEmailBody, toMailerAttachments } from "@/utils/types/mail";
import {
  approvalFromScheduledEmail,
  approveSendOperation,
  attachmentsForCard,
  requireSendApproval,
  type SendApproval,
} from "./send-approval";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: vi.fn(),
}));

const { memo, decide } = vi.hoisted(() => ({
  memo: new Map<string, string>(),
  decide: vi.fn(),
}));

vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  return {
    env: {
      ...original.env,
      DHARAHIL_BASE_URL: "https://gateway.test",
      DHARAHIL_API_KEY: "key",
      NEXT_PUBLIC_BASE_URL: "https://inbox.test",
    },
  };
});
vi.mock("@/utils/redis", () => ({
  redis: {
    get: async (key: string) => memo.get(key) ?? null,
    set: async (key: string, value: string) => {
      memo.set(key, value);
      return "OK";
    },
  },
}));
vi.mock("@/utils/dharahil/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/dharahil/client")>()),
  dharahilClient: {
    runApprovalLoop: decide,
    shouldProceed: (decision: { action: string }) =>
      decision.action === "APPROVED",
  },
}));
vi.mock("@/utils/auth", () => ({
  auth: vi.fn(async () => ({ user: { id: "user-1" } })),
}));
vi.mock("@/utils/mail", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/mail")>()),
  ensureEmailSendingEnabled: vi.fn(),
}));
vi.mock("@/utils/gmail/retry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/gmail/retry")>()),
  withGmailRetry: (fn: () => unknown) => fn(),
  withGmailNonIdempotentWriteRetry: (fn: () => unknown) => fn(),
}));
vi.mock("@/utils/outlook/retry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/outlook/retry")>()),
  withMicrosoftGraphRetry: (fn: () => unknown) => fn(),
  withMicrosoftGraphWriteRetry: (fn: () => unknown) => fn(),
}));

const logger = createScopedLogger("approval-view-test");
const gate = { emailAccountId: "account" };
const pdf = Buffer.from("%PDF-1.7 quarterly numbers");
const other = Buffer.from("%PDF-1.7 QUARTERLY NUMBERS");
const png = Buffer.from("\x89PNG\r\n\x1a\nimage", "latin1");

/** What the reviewer could open while each card was open. */
let views: string[][] = [];
let cards: Record<string, any>[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  memo.clear();
  views = [];
  cards = [];
  prisma.emailAccount.findUnique.mockResolvedValue({
    email: "me@example.com",
    account: { provider: "google" },
  } as never);
  prisma.emailAccount.findFirst.mockResolvedValue({ id: "account" } as never);
  decide.mockImplementation(async (call) => {
    cards.push(call);
    views.push(await openAll(call.toolArgs));
    return { action: "APPROVED" };
  });
});

afterEach(() => vi.restoreAllMocks());

describe("Gmail paths: the card links to the bytes that are sent", () => {
  it("send with payload and forwarded files", async () => {
    const gmail = fakeGmail();
    gmail.addMessage("source", [{ name: "source.pdf", bytes: other }]);

    await gmailSend(
      gmail.client,
      {
        to: "to@example.com",
        subject: "s",
        messageHtml: "<p>hi</p>",
        attachments: toMailerAttachments([payloadFile("report.pdf", pdf)]),
        replyToEmail: { threadId: "t", forwardedMessageId: "source" },
      },
      logger,
      gate,
    );

    expect(views).toEqual([[sha(pdf), sha(other)]]);
    expect(gmail.sent()).toContain(pdf.toString("base64"));
    expect(gmail.sent()).toContain(other.toString("base64"));
    expect(cards[0].toolArgs.attachments).toEqual([
      { filename: "report.pdf", size: pdf.length, sha256: sha(pdf) },
    ]);
  });

  it("reply", async () => {
    const gmail = fakeGmail();

    await gmailReply(
      gmail.client,
      {
        threadId: "t",
        headers: { from: "a@example.com", subject: "s" } as never,
        textPlain: "q",
      },
      "answer",
      undefined,
      { attachments: [{ filename: "report.pdf", content: pdf }] },
      gate,
    );

    expect(views).toEqual([[sha(pdf)]]);
    expect(gmail.sent()).toContain(pdf.toString("base64"));
  });

  it("sends an unnamed file under the name on the card", async () => {
    const gmail = fakeGmail();
    const outlook = fakeOutlook();
    const unnamed = {
      to: "to@example.com",
      subject: "s",
      messageHtml: "<p>hi</p>",
      attachments: [{ content: pdf }],
    };

    await gmailSend(gmail.client, unnamed, logger, gate);
    await outlookSend(outlook.client, unnamed, logger, undefined, gate);

    expect(cards[0].toolArgs.attachments[0].filename).toBe("attachment");
    expect(gmail.sent()).toContain("filename=attachment\r\n");
    expect(outlook.names()).toEqual(["attachment"]);
  });

  // Check 8: inline files are sent, so they are listed.
  it("forward, including a PDF marked inline", async () => {
    const gmail = fakeGmail();
    gmail.addMessage("source", [
      { name: "source.pdf", bytes: pdf, disposition: "inline" },
    ]);

    await gmailForward(
      gmail.client,
      { id: "source", threadId: "t", headers: { subject: "s" } } as never,
      { to: "to@example.com" },
      gate,
    );

    expect(views).toEqual([[sha(pdf)]]);
    expect(cards[0].toolArgs.forwardedAttachments).toEqual([
      {
        filename: "source.pdf",
        size: pdf.length,
        sha256: sha(pdf),
        inline: true,
      },
    ]);
    expect(gmail.sent()).toContain(pdf.toString("base64"));
    expect(gmail.attachmentReads()).toBe(1);
  });

  it("draft send, including its inline image", async () => {
    const gmail = fakeGmail();
    gmail.addDraft([
      { name: "report.pdf", bytes: pdf },
      { name: "logo.png", bytes: png, disposition: "inline" },
    ]);

    await gmailSendDraft(gmail.client, "r-1", gate);

    expect(views).toEqual([[sha(pdf), sha(png)]]);
    expect(gmail.draftsSent()).toBe(1);
  });
});

describe("Outlook paths: the card links to the bytes that are sent", () => {
  it("send with payload and forwarded files", async () => {
    const outlook = fakeOutlook([{ name: "source.pdf", bytes: other }]);

    await outlookSend(
      outlook.client,
      {
        to: "to@example.com",
        subject: "s",
        messageHtml: "<p>hi</p>",
        attachments: toMailerAttachments([payloadFile("report.pdf", pdf)]),
        replyToEmail: { threadId: "t", forwardedMessageId: "source" },
      },
      logger,
      undefined,
      gate,
    );

    expect(views).toEqual([[sha(pdf), sha(other)]]);
    expect(outlook.uploaded()).toEqual([sha(pdf)]);
  });

  it("reply", async () => {
    const outlook = fakeOutlook();

    await outlookReply(
      outlook.client,
      {
        id: "m-1",
        threadId: "t",
        headers: { from: "a@example.com", subject: "s" },
      } as never,
      "answer",
      logger,
      { attachments: [{ filename: "report.pdf", content: pdf }] },
      gate,
    );

    expect(views).toEqual([[sha(pdf)]]);
    expect(outlook.uploaded()).toEqual([sha(pdf)]);
  });

  it("forward, listing item attachments it can't open", async () => {
    const outlook = fakeOutlook([
      { name: "source.pdf", bytes: pdf },
      { name: "Meeting", type: "#microsoft.graph.itemAttachment" },
    ]);

    await outlookForward(
      outlook.client,
      { messageId: "source", to: "to@example.com" },
      logger,
      gate,
    );

    expect(views).toEqual([[sha(pdf), "404"]]);
    expect(cards[0].toolArgs.forwardedAttachments[1]).toMatchObject({
      filename: "Meeting",
      unopenable: { id: "att-1", type: "item" },
    });
  });

  it("draft send", async () => {
    const outlook = fakeOutlook([{ name: "report.pdf", bytes: pdf }]);

    await outlookSendDraft({
      client: outlook.client,
      draftId: "draft-1",
      logger,
      gate,
    });

    expect(views).toEqual([[sha(pdf)]]);
  });
});

describe("approved before the send", () => {
  const email = {
    providerDraftId: "r-1",
    to: "to@example.com",
    subject: "s",
    messageHtml: "<p>hi</p>",
  };

  // Check 3: a scheduled Gmail draft with an inline image raises one card.
  it("compose draft: one card, for the files the draft send carries", async () => {
    const gmail = fakeGmail();
    gmail.addDraft([
      { name: "report.pdf", bytes: pdf },
      { name: "logo.png", bytes: png, disposition: "inline" },
      { name: "", bytes: other },
    ]);

    const approval = await approveCompose(gmail, email);
    await gmailSendDraft(gmail.client, "r-1", { ...gate, approval });

    expect(views).toEqual([[sha(pdf), sha(png), sha(other)]]);
    expect(cards[0].toolArgs.attachments[2].filename).toBe("attachment");
    expect(gmail.draftsSent()).toBe(1);
  });

  it("compose forward without a draft: one card, listing the source", async () => {
    const gmail = fakeGmail();
    gmail.addMessage("source", [
      { name: "source.pdf", bytes: pdf, disposition: "inline" },
    ]);
    const forward = {
      to: "to@example.com",
      subject: "s",
      messageHtml: "<p>hi</p>",
      replyToEmail: { threadId: "t", forwardedMessageId: "source" },
    };

    const approval = await approveCompose(gmail, forward);
    await gmailSend(gmail.client, forward, logger, { ...gate, approval });

    expect(views).toEqual([[sha(pdf)]]);
    expect(gmail.sent()).toContain(pdf.toString("base64"));
  });

  // Check 2.
  it("compose draft: asks again for a same-name, same-size swap", async () => {
    const gmail = fakeGmail();
    gmail.addDraft([{ name: "report.pdf", bytes: pdf }]);
    const approval = await approveCompose(gmail, email);
    gmail.addDraft([{ name: "report.pdf", bytes: other }]);
    decide.mockResolvedValue({ action: "REJECTED" });

    await expect(
      gmailSendDraft(gmail.client, "r-1", { ...gate, approval }),
    ).rejects.toThrow("denied");

    expect(decide).toHaveBeenCalledTimes(2);
    expect(gmail.draftsSent()).toBe(0);
  });

  // Check 8.
  it("compose forward: lists only what its draft holds", async () => {
    const provider = createMockEmailProvider({
      getDraftAttachments: vi
        .fn()
        .mockResolvedValue({ messageId: "d", attachments: [] }),
    });

    const files = await attachmentsForCard(
      { ...email, replyToEmail: { threadId: "t", forwardedMessageId: "m" } },
      async () => provider,
    );

    expect(files).toEqual({ attachments: [] });
    expect(provider.getMessageAttachments).not.toHaveBeenCalled();
  });

  it("memo without hashes (before this release) does not ask again", async () => {
    const gmail = fakeGmail();
    gmail.addDraft([{ name: "report.pdf", bytes: pdf }]);
    prisma.scheduledEmail.findUnique.mockResolvedValue({
      status: "PROCESSING",
      payload: storedPayload(email),
      threadId: null,
      payloadHash: "hash",
    } as never);
    memo.set(
      `send-approval:account:${mutationId}:hash`,
      JSON.stringify({ edits: {}, attachments: [{ filename: "report.pdf" }] }),
    );

    const approval = await approvalFromScheduledEmail({
      emailAccountId: "account",
      mutationId,
      threadId: null,
      email,
    });
    await gmailSendDraft(gmail.client, "r-1", {
      ...gate,
      approval: approval!,
    });

    expect(decide).not.toHaveBeenCalled();
  });

  // Check 3: the stored payload is what the provider gate hashes.
  it.each([
    ["a base64 payload file", payloadFile("report.pdf", pdf)],
    [
      "an attached email",
      payloadFile(
        "a.eml",
        Buffer.from("Subject: x\r\n\r\nhi\r\n"),
        "message/rfc822",
      ),
    ],
  ])("scheduled payload with %s: no second card", async (_name, file) => {
    const gmail = fakeGmail();
    const scheduled = {
      to: "to@example.com",
      subject: "s",
      messageHtml: "<p>hi</p>",
      attachments: [file],
    };
    prisma.scheduledEmail.findUnique.mockResolvedValue({
      status: "PROCESSING",
      payload: storedPayload(scheduled),
      threadId: null,
      payloadHash: "hash",
    } as never);

    const approval = await approvalFromScheduledEmail({
      emailAccountId: "account",
      mutationId,
      threadId: null,
      email: scheduled,
    });
    await gmailSend(
      gmail.client,
      { ...scheduled, attachments: toMailerAttachments(scheduled.attachments) },
      logger,
      { ...gate, approval: approval! },
    );

    expect(decide).not.toHaveBeenCalled();
  });

  it("asks again when the payload bytes differ under the same name", async () => {
    const approved = await approveSendOperation({
      ...card,
      payloadHash: "hash",
      attachments: [{ filename: "a.txt", load: async () => pdf }],
    });

    await requireSendApproval({
      ...card,
      attachments: [{ filename: "a.txt", load: async () => other }],
      approval: approved.approval,
    });

    expect(decide).toHaveBeenCalledTimes(2);
  });

  it("does not fail an approved send when the forwarded files can't be listed", async () => {
    const approved = await approveSendOperation({
      ...card,
      payloadHash: "hash",
      forwardedAttachments: [{ filename: "a.txt", load: async () => pdf }],
    });

    await requireSendApproval({
      ...card,
      forwardedAttachments: async () => {
        throw new Error("Graph is down");
      },
      approval: approved.approval,
    });

    expect(decide).toHaveBeenCalledTimes(1);
  });

  it("plain-string calendar reply: one card", async () => {
    const gmail = fakeGmail();
    const ics = "BEGIN:VCALENDAR\r\nSUMMARY:résumé\r\nEND:VCALENDAR";

    await gmailSendText(
      gmail.client,
      {
        to: "to@example.com",
        subject: "s",
        messageText: "ok",
        attachments: [{ filename: "reply.ics", content: ics }],
      },
      gate,
    );

    expect(views).toEqual([[sha(ics)]]);
  });

  it("draft with card edits: one card, and the rewrite keeps an attached email", async () => {
    const eml = Buffer.from("Subject: x\r\n\r\nline\r\n");
    const gmail = fakeGmail();
    gmail.addDraft([{ name: "a.eml", bytes: eml, type: "message/rfc822" }]);
    decide.mockImplementation(async ({ toolArgs }) => ({
      action: "APPROVED",
      approvedArgs: { ...toolArgs, subject: "Fixed" },
    }));

    await gmailSendDraft(gmail.client, "r-1", gate, (changes, version) =>
      rewriteGmailDraft({
        gmail: gmail.client,
        draftId: "r-1",
        text: changes,
        expectedVersion: version,
      }),
    );

    expect(decide).toHaveBeenCalledTimes(1);
    expect(gmail.uploaded()).toContain(eml.toString());
  });

  it("refuses a draft rewritten while its card was open", async () => {
    const gmail = fakeGmail();
    gmail.addDraft([{ name: "report.pdf", bytes: pdf }]);
    decide.mockImplementation(async () => {
      gmail.addDraft([{ name: "report.pdf", bytes: other }]);
      return { action: "APPROVED" };
    });

    await expect(gmailSendDraft(gmail.client, "r-1", gate)).rejects.toThrow(
      "draft changed",
    );
    expect(gmail.draftsSent()).toBe(0);
  });

  it("does not ask or send when a file can't be read", async () => {
    await expect(
      requireSendApproval({
        ...card,
        attachments: [
          {
            filename: "a.txt",
            load: async () => {
              throw new Error("gone");
            },
          },
        ],
      }),
    ).rejects.toThrow("could not be read");

    expect(decide).not.toHaveBeenCalled();
  });
});

describe("an attached email Gmail keeps no bytes of", () => {
  const attachedEmail: FakeFile = {
    name: "original.eml",
    bytes: Buffer.alloc(0),
    type: "message/rfc822",
    unpacked: true,
  };

  it("draft send: listed as not openable, and sent", async () => {
    const gmail = fakeGmail();
    gmail.addDraft([attachedEmail, { name: "report.pdf", bytes: pdf }]);

    await gmailSendDraft(gmail.client, "r-1", gate);

    expect(views).toEqual([["404", sha(pdf)]]);
    expect(cards[0].toolArgs.attachments[0].unopenable.type).toBe("item");
    expect(gmail.draftsSent()).toBe(1);
  });

  it("forward: skipped, with one card for a scheduled one", async () => {
    const gmail = fakeGmail();
    gmail.addMessage("source", [
      attachedEmail,
      { name: "report.pdf", bytes: pdf },
    ]);
    const forward = {
      to: "to@example.com",
      subject: "s",
      messageHtml: "<p>hi</p>",
      replyToEmail: { threadId: "t", forwardedMessageId: "source" },
    };

    const approval = await approveCompose(gmail, forward);
    await gmailSend(gmail.client, forward, logger, { ...gate, approval });

    expect(views).toEqual([[sha(pdf)]]);
    expect(gmail.sent()).not.toContain("original.eml");
  });
});

// The approved mail must be retried, not marked failed.
describe("a rate limit while re-reading approved files", () => {
  it.each([
    ["google", gmailDraftProvider],
    ["microsoft", outlookDraftProvider],
  ])("%s: the durable send is retried", async (providerName, setup) => {
    const { provider, limit } = setup();
    decide.mockResolvedValue({ action: "APPROVED" });
    prisma.emailSendOperation.create.mockImplementation((async ({
      data,
    }: {
      data: object;
    }) => ({ id: "operation", status: "PROCESSING", ...data })) as never);
    provider.updateDraft = vi.fn(async () => limit());

    const outcome = await executeDurableEmailSend({
      emailAccountId: "account",
      getEmailProvider: async () => provider,
      input: {
        mutationId,
        threadId: null,
        messageIds: [],
        queuedAt: Date.now(),
        email: {
          providerDraftId: "r-1",
          to: "to@example.com",
          subject: "s",
          messageHtml: "<p>hi</p>",
        },
      },
      logger,
      provider: providerName,
    });

    expect(outcome.status).toBe("retry");
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it("logs the status of a wrapped error, never its text", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(
      requireSendApproval({
        ...card,
        attachments: [
          {
            filename: "secret-name.pdf",
            load: async () => {
              throw Object.assign(new Error("secret-name.pdf is gone"), {
                status: 500,
                code: "backendError",
              });
            },
          },
        ],
      }),
    ).rejects.toThrow("could not be read");

    const output = JSON.stringify(warn.mock.calls);
    expect(output).toContain("backendError");
    expect(output).toContain("500");
    expect(output).not.toContain("secret-name");
  });
});

function gmailDraftProvider() {
  const gmail = fakeGmail();
  gmail.addDraft([{ name: "report.pdf", bytes: pdf }]);
  const provider = createMockEmailProvider({
    getDraftAttachments: (draftId) =>
      getGmailDraftAttachments(gmail.client, draftId),
    getAttachmentStream: (messageId, attachmentId) =>
      getGmailAttachmentStream(gmail.client, messageId, attachmentId),
    sendDraft: (draftId, options) =>
      gmailSendDraft(gmail.client, draftId, {
        ...gate,
        approval: options?.approval,
      }),
  });
  // The draft is saved between the card and the send.
  return { provider, limit: () => gmail.rateLimit() };
}

function outlookDraftProvider() {
  const outlook = fakeOutlook([{ name: "report.pdf", bytes: pdf }]);
  const provider = createMockEmailProvider({
    getDraftAttachments: async (draftId) => ({
      messageId: draftId,
      attachments:
        (await listOutlookDraftAttachments({
          client: outlook.client,
          draftId,
          logger,
        })) ?? [],
    }),
    getAttachmentStream: (messageId, attachmentId) =>
      getOutlookAttachmentStream(outlook.client, messageId, attachmentId),
    sendDraft: (draftId, options) =>
      outlookSendDraft({
        client: outlook.client,
        draftId,
        logger,
        gate: { ...gate, approval: options?.approval },
      }),
  });
  return { provider, limit: () => outlook.rateLimit() };
}

describe("the card", () => {
  const withFile = {
    ...card,
    attachments: [{ filename: "secret-name.pdf", load: async () => pdf }],
  };

  // Check 9.
  it("hints every argument, and only when there are files", async () => {
    await requireSendApproval({
      ...card,
      bodyHtml: '<p>hi</p><div class="gmail_quote">older</div>',
      attachments: withFile.attachments,
    });
    await requireSendApproval(card);

    const [{ toolArgs, cardArgs, displayHints }, plain] = cards as any[];
    const fields = displayHints.sections.flatMap((s: any) => s.fields);
    expect(fields.map((f: any) => f.key)).toEqual(Object.keys(toolArgs));
    expect(
      Object.fromEntries(fields.map((f: any) => [f.key, f.type])),
    ).toMatchObject({
      attachments_link: "url",
      attachments: "json",
      body: "markdown",
      quoted_history: "markdown",
      to: "text",
    });
    expect(cardArgs.attachments_link).toBe(toolArgs.attachments_link);
    expect(toolArgs.attachments_link).toMatch(
      /^https:\/\/inbox\.test\/approval-files\/[0-9a-f]{64}$/,
    );
    expect(plain.toolArgs).not.toHaveProperty("attachments_link");
    expect(plain.displayHints).toBeUndefined();
  });

  // Check 5.
  it("keeps the link for the same operation and content, and changes it for other bytes", async () => {
    await requireSendApproval(withFile);
    await requireSendApproval(withFile);
    await requireSendApproval({
      ...card,
      attachments: [{ filename: "secret-name.pdf", load: async () => other }],
    });

    const [first, again, changed] = cards as any[];
    expect(again.toolArgs.attachments_link).toBe(
      first.toolArgs.attachments_link,
    );
    expect(again.context.idempotencyKey).toBe(first.context.idempotencyKey);
    expect(changed.toolArgs.attachments_link).not.toBe(
      first.toolArgs.attachments_link,
    );
    expect(changed.context.idempotencyKey).not.toBe(
      first.context.idempotencyKey,
    );
  });

  // Check 4.
  it.each([
    ["approve", async () => ({ action: "APPROVED" })],
    ["reject", async () => ({ action: "REJECTED" })],
    ["expire", async () => ({ action: "EXPIRED" })],
    [
      "throw",
      async () => {
        throw new Error("gateway down");
      },
    ],
  ])("removes the files after %s", async (_name, outcome) => {
    let link = "";
    decide.mockImplementation(async ({ toolArgs }) => {
      link = toolArgs.attachments_link;
      expect(await open(link, 0)).toBe(sha(pdf));
      return outcome();
    });

    await requireSendApproval(withFile).catch(() => {});

    expect(await open(link, 0)).toBe("404");
  });

  it("keeps the files until both waits on one card are over", async () => {
    const decisions: (() => void)[] = [];
    decide.mockImplementation(
      () =>
        new Promise((resolve) =>
          decisions.push(() => resolve({ action: "APPROVED" })),
        ),
    );
    const first = requireSendApproval(withFile);
    const second = requireSendApproval(withFile);
    await vi.waitFor(() => expect(decisions).toHaveLength(2));
    const link = decide.mock.calls[0][0].toolArgs.attachments_link;

    decisions[0]();
    await first;
    expect(await open(link, 0)).toBe(sha(pdf));

    decisions[1]();
    await second;
    expect(await open(link, 0)).toBe("404");
  });

  it("logs no file names or bytes", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map(
      (level) => vi.spyOn(console, level).mockImplementation(() => {}),
    );

    await requireSendApproval(withFile);

    const output = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
    expect(output).not.toContain("secret-name");
    expect(output).not.toContain("quarterly");
  });
});

const mutationId = "7f0c3b9e-2c1d-4d6e-9b2a-1f0e5d4c3b2a";
const card = {
  operation: "send_email",
  provider: "gmail" as const,
  emailAccountId: "account",
  operationId: "operation-1",
  to: "to@example.com",
  subject: "s",
  bodyText: "body",
};

function storedPayload(email: SendEmailBody) {
  return {
    clientMutationId: mutationId,
    threadId: null,
    messageIds: [],
    email,
    sendAt: null,
    remindAt: null,
  };
}

async function approveCompose(
  gmail: ReturnType<typeof fakeGmail>,
  email: SendEmailBody,
): Promise<SendApproval> {
  const provider = createMockEmailProvider({
    getDraftAttachments: (draftId) =>
      getGmailDraftAttachments(gmail.client, draftId),
    getAttachmentStream: (messageId, attachmentId) =>
      getGmailAttachmentStream(gmail.client, messageId, attachmentId),
    getMessageAttachments: (messageId) =>
      new GmailProvider(gmail.client, logger).getMessageAttachments(messageId),
  });
  const { approval } = await approveSendOperation({
    operation: "schedule_email",
    emailAccountId: "account",
    operationId: mutationId,
    payloadHash: "hash",
    to: email.to,
    subject: email.subject,
    bodyHtml: email.messageHtml,
    loadAttachments: () => attachmentsForCard(email, async () => provider),
  });
  return approval;
}

async function openAll(toolArgs: Record<string, any>) {
  const link = toolArgs.attachments_link;
  if (!link) return [];
  const count =
    (toolArgs.attachments?.length ?? 0) +
    (toolArgs.forwardedAttachments?.length ?? 0);
  const opened: string[] = [];
  for (let index = 0; index < count; index++)
    opened.push(await open(link, index));
  return opened;
}

/** The hash of what the file route serves, or its error status. */
async function open(link: string, index: number) {
  const viewId = link.split("/").at(-1)!;
  const response = await GET(
    new NextRequest(`https://inbox.test/api/approval-files/${viewId}/${index}`),
    { params: Promise.resolve({ viewId, index: String(index) }) },
  );
  if (!response.ok) return String(response.status);
  return sha(Buffer.from(await response.arrayBuffer()));
}

function sha(bytes: Buffer | string) {
  return createHash("sha256").update(bytes).digest("hex");
}

function payloadFile(
  filename: string,
  bytes: Buffer,
  contentType = "application/pdf",
) {
  return { filename, content: bytes.toString("base64"), contentType };
}

type FakeFile = {
  name: string;
  bytes: Buffer;
  type?: string;
  disposition?: "attachment" | "inline";
  /** Listed by Gmail as parts, with no bytes of its own. */
  unpacked?: boolean;
};

function fakeGmail() {
  const messages = new Map<string, gmail_v1.Schema$Message>();
  const blobs = new Map<string, Buffer>();
  const sent: string[] = [];
  const uploads: string[] = [];
  let draftMessageId = "";
  let draftsSent = 0;
  let version = 0;
  let limited = false;

  const addMessage = (id: string, files: FakeFile[], labelIds = ["INBOX"]) => {
    messages.set(id, {
      id,
      threadId: "t",
      labelIds,
      payload: {
        mimeType: "multipart/mixed",
        headers: [
          { name: "To", value: "to@example.com" },
          { name: "Subject", value: "s" },
        ],
        parts: [
          {
            partId: "0",
            mimeType: "text/plain",
            body: { data: Buffer.from("hi").toString("base64url") },
          },
          ...files.map((file, index) => {
            if (file.unpacked)
              return {
                partId: String(index + 1),
                mimeType: file.type,
                filename: file.name,
                body: { size: 0 },
                parts: [
                  {
                    partId: `${index + 1}.0`,
                    mimeType: "text/plain",
                    body: { data: "aGk", size: 2 },
                  },
                ],
              };
            const attachmentId = `${id}-${index}`;
            blobs.set(attachmentId, file.bytes);
            return {
              partId: String(index + 1),
              mimeType: file.type ?? "application/pdf",
              filename: file.name,
              headers: [
                {
                  name: "Content-Disposition",
                  value: file.disposition ?? "attachment",
                },
                ...(file.disposition === "inline"
                  ? [{ name: "Content-ID", value: `<cid-${index}>` }]
                  : []),
              ],
              body: { attachmentId, size: file.bytes.length },
            };
          }),
        ],
      },
    });
  };
  const attachmentsGet = vi.fn(
    async ({ id }: { id: string }, options?: { responseType?: string }) => {
      if (limited)
        throw Object.assign(new Error("Quota exceeded"), {
          code: 429,
          status: 429,
        });
      const bytes = blobs.get(id)!;
      const data = { data: bytes.toString("base64url"), size: bytes.length };
      return options?.responseType === "stream"
        ? { data: Readable.from([Buffer.from(JSON.stringify(data))]) }
        : { data };
    },
  );
  const read = async (request: any) =>
    request.media
      ? Buffer.concat(await request.media.body.toArray()).toString()
      : Buffer.from(
          request.requestBody.raw ?? request.requestBody.message.raw,
          "base64url",
        ).toString();

  const client = {
    context: { _options: {} },
    users: {
      messages: {
        get: async ({ id }: { id: string }) => ({ data: messages.get(id) }),
        send: async (request: any) => {
          sent.push(await read(request));
          return { data: { id: "sent", threadId: "t" } };
        },
        attachments: { get: attachmentsGet },
      },
      drafts: {
        get: async () => ({
          data: { id: "r-1", message: messages.get(draftMessageId) },
        }),
        update: async (request: any) => {
          uploads.push(await read(request));
          return { data: { id: "r-1" } };
        },
        send: async () => {
          draftsSent++;
          return { data: { id: "sent", threadId: "t" } };
        },
      },
    },
  } as unknown as gmail_v1.Gmail;

  return {
    client,
    addMessage,
    rateLimit() {
      limited = true;
    },
    /** A new draft version, with a new message id, as Gmail does. */
    addDraft(files: FakeFile[]) {
      draftMessageId = `draft-${++version}`;
      addMessage(draftMessageId, files, ["DRAFT"]);
    },
    sent: () => sent.join("").replace(/\r\n(?=[A-Za-z0-9+/=])/g, ""),
    uploaded: () => uploads.join(""),
    draftsSent: () => draftsSent,
    attachmentReads: () => attachmentsGet.mock.calls.length,
  };
}

/** Every message, source or draft, holds the same files. */
function fakeOutlook(
  files: { name: string; bytes?: Buffer; type?: string }[] = [],
) {
  const uploaded: string[] = [];
  const names: string[] = [];
  let limited = false;
  const api = (path: string) => {
    const listed = {
      value: files.map((file, index) => ({
        id: `att-${index}`,
        name: file.name,
        size: file.bytes?.length ?? 100,
        ...(file.type && { "@odata.type": file.type }),
      })),
    };
    const value = path.match(/attachments\/att-(\d+)\/\$value$/);
    const request = {
      select: () => request,
      expand: () => request,
      options: () => request,
      responseType: () => request,
      patch: async () => ({}),
      get: async () => {
        if (value && limited) return new Response("busy", { status: 429 });
        if (value)
          return new Response(new Uint8Array(files[Number(value[1])].bytes!));
        if (path.endsWith("/attachments")) return listed;
        return {
          id: path.split("/").at(-1),
          conversationId: "c",
          subject: "s",
          toRecipients: [{ emailAddress: { address: "to@example.com" } }],
          body: { contentType: "text", content: "body" },
        };
      },
      post: async (body: any) => {
        if (path.endsWith("/attachments")) names.push(body.name);
        if (path.endsWith("/attachments"))
          uploaded.push(sha(Buffer.from(body.contentBytes, "base64")));
        return { id: "new", conversationId: "c" };
      },
    };
    return request;
  };
  return {
    client: { getClient: () => ({ api }) } as unknown as OutlookClient,
    uploaded: () => uploaded,
    names: () => names,
    rateLimit() {
      limited = true;
    },
  };
}
