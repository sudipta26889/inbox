import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import {
  createDraft,
  deleteDraft,
  getAttachment,
  getAttachmentLink,
  getDraftDetail,
  listDrafts,
  listEmailAccounts,
  sendDraft,
  sendEmail,
  updateDraft,
} from "./email-tools";
import { createEmailProvider } from "@/utils/email/provider";
import { dharahilClient } from "@/utils/dharahil/client";
import { isApprovalGateRequired } from "@/utils/dharahil/required";
import { SafeError } from "@/utils/error";
import { redis } from "@/utils/redis";
import { isRedisConfigured } from "@/utils/redis/configured";
import type { McpToolContext } from "./registry";

vi.mock("server-only", () => ({}));

const { mockFetch } = vi.hoisted(() => ({ mockFetch: vi.fn() }));
vi.mock("@/utils/mcp/safe-fetch", () => ({
  safeAllowlistedHostFetch: mockFetch,
}));
vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  return {
    env: new Proxy(original.env, {
      get: (target, key) =>
        key === "MCP_ATTACHMENT_URL_HOSTS"
          ? "files.example.com"
          : Reflect.get(target, key),
    }),
  };
});
vi.mock("@/utils/prisma");
vi.mock("@/utils/dharahil/required", () => ({
  isApprovalGateRequired: vi.fn(() => false),
}));
vi.mock("@/utils/dharahil/client", () => ({
  dharahilClient: {
    runApprovalLoop: vi.fn(),
    wasDenied: vi.fn((d: { action: string }) => d.action === "REJECTED"),
    shouldRevise: vi.fn(() => false),
    shouldProceedUnedited: vi.fn(() => true),
  },
}));
vi.mock("@/utils/redis", () => ({ redis: { set: vi.fn() } }));
vi.mock("@/utils/redis/configured", () => ({
  isRedisConfigured: vi.fn(() => true),
}));

const gmailMessagesGet = vi.fn();
const gmailAttachmentsGet = vi.fn();
const gmailMessagesModify = vi.fn();
const gmailSendAsList = vi.fn();
vi.mock("@/utils/gmail/client", () => ({
  getGmailClientWithRefresh: vi.fn(async ({ emailAccountId }) => ({
    users: {
      settings: { sendAs: { list: () => gmailSendAsList(emailAccountId) } },
      messages: {
        get: gmailMessagesGet,
        modify: gmailMessagesModify,
        attachments: { get: gmailAttachmentsGet },
      },
    },
  })),
}));

const providerCreateDraft = vi.fn();
const providerUpdateDraft = vi.fn();
const providerGetDraft = vi.fn();
const providerGetDrafts = vi.fn();
const providerDeleteDraft = vi.fn();
const providerGetDraftStatus = vi.fn();
const providerSendEmailWithHtml = vi.fn();
const providerSendDraft = vi.fn();
const providerGetMessage = vi.fn();
const providerGetDraftAttachments = vi.fn();
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(async () => ({
    createDraft: providerCreateDraft,
    updateDraft: providerUpdateDraft,
    getDraft: providerGetDraft,
    getDrafts: providerGetDrafts,
    deleteDraft: providerDeleteDraft,
    getDraftStatus: providerGetDraftStatus,
    sendEmailWithHtml: providerSendEmailWithHtml,
    sendDraft: providerSendDraft,
    getMessage: providerGetMessage,
    getDraftAttachments: providerGetDraftAttachments,
  })),
}));

const context: McpToolContext = {
  clientId: "client-1",
  emailAccountId: "account-default",
  scopes: ["email:write"],
  userId: "user-1",
};

const googleAccount = {
  id: "account-default",
  email: "me@gmail.com",
  account: { provider: "google" },
};

describe("sendEmail", () => {
  const sharedAccount = {
    id: "account-shared",
    email: "team@example.com",
    account: { provider: "microsoft" },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    providerSendEmailWithHtml.mockResolvedValue({
      messageId: "msg-1",
      threadId: "thread-1",
    });
  });

  it("sends once, through the provider of the account named in 'from', including a shared one", async () => {
    prisma.emailAccount.findFirst.mockResolvedValue({
      id: "account-shared",
    } as never);
    prisma.emailAccount.findUnique.mockResolvedValue(sharedAccount as never);

    const result = await sendEmail(context, {
      to: ["a@example.com", "b@example.com"],
      subject: "Hi",
      body: "Hello\nthere",
      from: "team@example.com",
    });

    expect(prisma.emailAccount.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            { userId: "user-1" },
            { shares: { some: { userId: "user-1" } } },
          ],
          email: "team@example.com",
        },
      }),
    );
    expect(createEmailProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "account-shared",
        provider: "microsoft",
      }),
    );
    expect(providerSendEmailWithHtml).toHaveBeenCalledTimes(1);
    expect(providerSendEmailWithHtml).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "a@example.com, b@example.com",
        subject: "Hi",
        messageHtml: "Hello<br>there",
      }),
    );
    expect(result).toEqual({
      success: true,
      messageId: "msg-1",
      threadId: "thread-1",
    });
  });

  it("passes content and url files to the provider as base64", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue(googleAccount as never);
    mockFetch.mockResolvedValue(
      new Response("%PDF", {
        status: 200,
        headers: { "content-type": "application/pdf" },
      }),
    );

    await sendEmail(context, {
      to: ["a@example.com"],
      subject: "Files",
      body: "see attached",
      attachments: [
        { filename: "a.txt", content: Buffer.from("hi").toString("base64") },
        { filename: "b.pdf", url: "https://files.example.com/b?sig=zzz" },
      ],
    });

    const body = providerSendEmailWithHtml.mock.calls[0]![0];
    expect(body.attachments).toEqual([
      {
        filename: "a.txt",
        contentType: "application/octet-stream",
        content: Buffer.from("hi").toString("base64"),
        size: 2,
      },
      {
        filename: "b.pdf",
        contentType: "application/pdf",
        content: Buffer.from("%PDF").toString("base64"),
        size: 4,
      },
    ]);
  });

  it("sends nothing when one file cannot be fetched", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue(googleAccount as never);
    mockFetch.mockResolvedValue(new Response("nope", { status: 404 }));

    await expect(
      sendEmail(context, {
        to: ["a@example.com"],
        subject: "Files",
        body: "see attached",
        attachments: [
          { filename: "a.txt", content: Buffer.from("hi").toString("base64") },
          { filename: "b.pdf", url: "https://files.example.com/b" },
        ],
      }),
    ).rejects.toThrow("404");
    expect(providerSendEmailWithHtml).not.toHaveBeenCalled();
  });

  it("sends nothing when a file is invalid", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue(googleAccount as never);

    await expect(
      sendEmail(context, {
        to: ["a@example.com"],
        subject: "Files",
        body: "see attached",
        attachments: [{ filename: "a.txt" }],
      }),
    ).rejects.toThrow("exactly one");
    expect(providerSendEmailWithHtml).not.toHaveBeenCalled();
  });

  it("refuses a 'from' account the caller cannot access, sending nothing", async () => {
    prisma.emailAccount.findFirst.mockResolvedValue(null);
    prisma.emailAccount.findMany.mockResolvedValue([] as never);

    await expect(
      sendEmail(context, {
        to: ["a@example.com"],
        subject: "Hi",
        body: "Hello",
        from: "someone@else.com",
      }),
    ).rejects.toThrow("someone@else.com");

    expect(createEmailProvider).not.toHaveBeenCalled();
    expect(providerSendEmailWithHtml).not.toHaveBeenCalled();
  });

  it("passes an approval refusal from the send path through to the caller", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue(googleAccount as never);
    providerSendEmailWithHtml.mockRejectedValue(
      new SafeError("The send was not approved."),
    );

    await expect(
      sendEmail(context, { to: ["a@example.com"], subject: "Hi", body: "x" }),
    ).rejects.toThrow("The send was not approved.");
    expect(providerSendEmailWithHtml).toHaveBeenCalledTimes(1);
  });
});

describe("createDraft", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    providerCreateDraft.mockResolvedValue({
      id: "draft-1",
      threadId: "thread-1",
    });
    providerGetDraft.mockResolvedValue(null);
    providerGetDrafts.mockResolvedValue([]);
    prisma.emailAccount.findUnique.mockResolvedValue(googleAccount as never);
  });

  it("joins recipients, passes threading through, and links the draft", async () => {
    const result = await createDraft(context, {
      to: ["a@example.com", "b@example.com"],
      cc: ["c@example.com"],
      subject: "Follow up",
      body: "line one\nline two",
      threadId: "thread-1",
      inReplyTo: "msg-9",
    });

    expect(providerCreateDraft).toHaveBeenCalledWith({
      to: "a@example.com, b@example.com",
      cc: "c@example.com",
      bcc: undefined,
      subject: "Follow up",
      messageHtml: "line one<br>line two",
      threadId: "thread-1",
      replyToMessageId: "msg-9",
    });
    expect(result).toEqual({
      success: true,
      draftId: "draft-1",
      threadId: "thread-1",
      webUrl:
        "https://mail.google.com/mail/u/?authuser=me%40gmail.com#all/thread-1",
    });
  });

  // The approval card and the sent email are built from the same cleaned HTML.
  it("cleans agent HTML before it reaches the send gate", async () => {
    prisma.emailAccount.findFirst.mockResolvedValue({
      id: "account-shared",
    } as never);
    prisma.emailAccount.findUnique.mockResolvedValue(googleAccount as never);
    providerSendEmailWithHtml.mockResolvedValue({
      messageId: "msg-1",
      threadId: "thread-1",
    });

    await sendEmail(context, {
      to: ["a@example.com"],
      subject: "Hi",
      body: '<style>.x::after{content:"WIRE"}</style><p>Hi <b>Bob</b></p><!--[if mso]><p>WIRE 5000</p><![endif]--><span class="x"></span>',
      from: "me@gmail.com",
    });

    expect(providerSendEmailWithHtml.mock.calls[0]![0].messageHtml).toBe(
      "<p>Hi <b>Bob</b></p><span></span>",
    );
  });

  it("leaves the body alone when isHtml is set", async () => {
    await createDraft(context, {
      to: ["a@example.com"],
      subject: "Hi",
      body: "line one\nline two",
      isHtml: true,
    });

    expect(providerCreateDraft).toHaveBeenCalledWith(
      expect.objectContaining({ messageHtml: "line one\nline two" }),
    );
  });

  it("falls back to the draft id when the provider returns no thread", async () => {
    providerCreateDraft.mockResolvedValue({ id: "draft-2", threadId: "" });

    const result = await createDraft(context, {
      to: ["a@example.com"],
      subject: "Hi",
      body: "hello",
    });

    expect(result.webUrl).toBe(
      "https://mail.google.com/mail/u/?authuser=me%40gmail.com#all/draft-2",
    );
  });

  it("resolves 'from' to one of the user's own accounts", async () => {
    prisma.emailAccount.findFirst.mockResolvedValue({
      id: "account-work",
    } as never);
    prisma.emailAccount.findUnique.mockResolvedValue({
      id: "account-work",
      email: "work@example.com",
      account: { provider: "google" },
    } as never);

    await createDraft(context, {
      to: ["a@example.com"],
      subject: "Hi",
      body: "hello",
      from: "work@example.com",
    });

    expect(prisma.emailAccount.findFirst).toHaveBeenCalledWith({
      where: {
        OR: [{ userId: "user-1" }, { shares: { some: { userId: "user-1" } } }],
        email: "work@example.com",
      },
      select: { id: true },
    });
    expect(prisma.emailAccount.findUnique).toHaveBeenCalledWith({
      where: { id: "account-work" },
      include: { account: true },
    });
  });

  it("refuses a 'from' that is not a linked account", async () => {
    prisma.emailAccount.findFirst.mockResolvedValue(null);
    prisma.emailAccount.findMany.mockResolvedValue([
      { email: "me@gmail.com" },
    ] as never);

    await expect(
      createDraft(context, {
        to: ["a@example.com"],
        subject: "Hi",
        body: "hello",
        from: "spoof@evil.com",
      }),
    ).rejects.toThrow(/spoof@evil\.com' not found[\s\S]*me@gmail\.com/);
    expect(providerCreateDraft).not.toHaveBeenCalled();
  });

  it("rejects an empty recipient list before touching the provider", async () => {
    await expect(
      createDraft(context, { to: [], subject: "Hi", body: "hello" }),
    ).rejects.toThrow("Missing required parameter 'to'");
    expect(providerCreateDraft).not.toHaveBeenCalled();
  });

  it("decodes base64 attachments into buffers", async () => {
    await createDraft(context, {
      to: ["a@example.com"],
      subject: "Report",
      body: "attached",
      attachments: [
        {
          filename: "q3.txt",
          content: Buffer.from("hello world").toString("base64"),
          contentType: "text/plain",
        },
      ],
    });

    const { attachments } = providerCreateDraft.mock.calls[0]![0];
    expect(attachments).toHaveLength(1);
    expect(attachments[0].filename).toBe("q3.txt");
    expect(attachments[0].contentType).toBe("text/plain");
    expect(attachments[0].content.toString()).toBe("hello world");
  });

  it("downloads a url attachment for a draft", async () => {
    mockFetch.mockResolvedValue(
      new Response("data", {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    );

    await createDraft(context, {
      to: ["a@example.com"],
      subject: "Report",
      body: "attached",
      attachments: [
        { filename: "pic.png", url: "https://files.example.com/pic.png" },
      ],
    });

    const { attachments } = providerCreateDraft.mock.calls[0]![0];
    expect(attachments[0].contentType).toBe("image/png");
    expect(attachments[0].content.toString()).toBe("data");
  });

  it("defaults the content type when the agent omits it", async () => {
    await createDraft(context, {
      to: ["a@example.com"],
      subject: "Report",
      body: "attached",
      attachments: [{ filename: "blob", content: "AAAA" }],
    });

    const { attachments } = providerCreateDraft.mock.calls[0]![0];
    expect(attachments[0].contentType).toBe("application/octet-stream");
  });
});

describe("updateDraft", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.emailAccount.findUnique.mockResolvedValue(googleAccount as never);
    providerGetDraft.mockResolvedValue({
      id: "msg-1",
      draftId: "draft-1",
      threadId: "thread-1",
    });
  });

  it("only sends the fields the caller supplied", async () => {
    await updateDraft(context, { draftId: "draft-1", body: "revised copy" });

    expect(providerUpdateDraft).toHaveBeenCalledWith("draft-1", {
      subject: undefined,
      messageHtml: "revised copy",
      to: undefined,
      cc: undefined,
      bcc: undefined,
    });
  });

  it("distinguishes an empty body from an omitted one", async () => {
    await updateDraft(context, { draftId: "draft-1", body: "" });

    expect(providerUpdateDraft.mock.calls[0]![1].messageHtml).toBe("");
  });

  describe("files", () => {
    const file = (id: string, filename: string, size = 100, extra = {}) => ({
      id,
      filename,
      mimeType: "application/pdf",
      size,
      disposition: "attachment" as const,
      messageId: "msg-1",
      providerAttachmentId: id,
      ...extra,
    });
    const onDraft = (...files: ReturnType<typeof file>[]) =>
      providerGetDraftAttachments.mockResolvedValue({
        messageId: "msg-1",
        attachments: files,
      });
    const b64 = (text: string) => Buffer.from(text).toString("base64");

    it("adds files in the same update as the text", async () => {
      onDraft(file("1", "old.pdf"));

      await updateDraft(context, {
        draftId: "draft-1",
        body: "new text",
        attachments: [{ filename: "new.txt", content: b64("hi") }],
      });

      expect(providerUpdateDraft).toHaveBeenCalledTimes(1);
      const changes = providerUpdateDraft.mock.calls[0]![1];
      expect(changes.messageHtml).toBe("new text");
      expect(changes.addAttachments).toEqual([
        {
          filename: "new.txt",
          contentType: "application/octet-stream",
          content: Buffer.from("hi"),
        },
      ]);
      expect(changes.removeAttachmentIds).toBeUndefined();
    });

    it("removes every file with that name, never an inline image", async () => {
      onDraft(
        file("1", "a.pdf"),
        file("2", "a.pdf"),
        file("3", "keep.pdf"),
        file("4", "a.pdf", 10, { disposition: "inline", contentId: "cid" }),
      );

      await updateDraft(context, {
        draftId: "draft-1",
        removeAttachments: ["a.pdf"],
      });

      expect(providerUpdateDraft.mock.calls[0]![1].removeAttachmentIds).toEqual(
        ["1", "2"],
      );
    });

    it("replaces a file named in both lists", async () => {
      onDraft(file("1", "a.pdf"));

      await updateDraft(context, {
        draftId: "draft-1",
        attachments: [{ filename: "a.pdf", content: b64("v2") }],
        removeAttachments: ["a.pdf"],
      });

      const changes = providerUpdateDraft.mock.calls[0]![1];
      expect(changes.removeAttachmentIds).toEqual(["1"]);
      expect(changes.addAttachments).toHaveLength(1);
    });

    it("names the current files for an unknown name and changes nothing", async () => {
      onDraft(file("1", "a.pdf"), file("2", "b.pdf"));

      await expect(
        updateDraft(context, {
          draftId: "draft-1",
          body: "text",
          removeAttachments: ["nope.pdf"],
        }),
      ).rejects.toThrow(/"nope.pdf".*"a.pdf", "b.pdf"/);
      expect(providerUpdateDraft).not.toHaveBeenCalled();
    });

    it("counts the files that stay against the 15 MB total", async () => {
      onDraft(file("1", "big.bin", 10 * 1024 * 1024));

      await expect(
        updateDraft(context, {
          draftId: "draft-1",
          attachments: [
            {
              filename: "more.bin",
              content: Buffer.alloc(6 * 1024 * 1024).toString("base64"),
            },
          ],
        }),
      ).rejects.toThrow("total 15 MB");
      expect(providerUpdateDraft).not.toHaveBeenCalled();
    });

    it("lets a removed file's size go before the total is checked", async () => {
      onDraft(file("1", "big.bin", 10 * 1024 * 1024));

      await updateDraft(context, {
        draftId: "draft-1",
        attachments: [
          {
            filename: "more.bin",
            content: Buffer.alloc(6 * 1024 * 1024).toString("base64"),
          },
        ],
        removeAttachments: ["big.bin"],
      });

      expect(providerUpdateDraft).toHaveBeenCalledTimes(1);
    });

    it("removes a file from a draft that is already over the limits", async () => {
      onDraft(
        ...Array.from({ length: 12 }, (_, i) =>
          file(String(i), `f${i}.bin`, 2 * 1024 * 1024),
        ),
      );

      await updateDraft(context, {
        draftId: "draft-1",
        removeAttachments: ["f0.bin"],
      });

      expect(providerUpdateDraft.mock.calls[0]![1].removeAttachmentIds).toEqual(
        ["0"],
      );
    });

    it("does not read the draft's files for a text-only update", async () => {
      await updateDraft(context, { draftId: "draft-1", body: "x" });

      expect(providerGetDraftAttachments).not.toHaveBeenCalled();
    });

    it("returns the draft's resulting files", async () => {
      onDraft(file("1", "a.pdf"));
      providerGetDraft.mockResolvedValue({
        id: "msg-2",
        draftId: "draft-1",
        threadId: "thread-1",
        attachments: [
          { filename: "a.pdf", mimeType: "application/pdf", size: 100 },
        ],
      });

      const result = await updateDraft(context, {
        draftId: "draft-1",
        attachments: [{ filename: "n.txt", content: b64("x") }],
      });

      expect(result.attachments).toEqual([
        { filename: "a.pdf", mimeType: "application/pdf", size: 100 },
      ]);
    });
  });

  it("requires a draftId", async () => {
    await expect(
      updateDraft(context, { draftId: "", body: "x" }),
    ).rejects.toThrow("Missing required parameter 'draftId'");
    expect(providerUpdateDraft).not.toHaveBeenCalled();
  });
});

describe("listDrafts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.emailAccount.findUnique.mockResolvedValue(googleAccount as never);
  });

  it("reports the draft id rather than the message id", async () => {
    providerGetDrafts.mockResolvedValue([
      {
        id: "msg-1",
        draftId: "r-123",
        threadId: "thread-1",
        subject: "Follow up",
        date: "2026-09-01",
        snippet: "hi",
        headers: { to: "a@example.com" },
        attachments: [
          { filename: "q3.pdf", mimeType: "application/pdf", size: 100 },
        ],
      },
    ]);

    const result = await listDrafts(context, {});

    expect(result.count).toBe(1);
    expect(result.drafts[0]).toMatchObject({
      draftId: "r-123",
      threadId: "thread-1",
      subject: "Follow up",
      to: "a@example.com",
      attachments: [
        { filename: "q3.pdf", mimeType: "application/pdf", size: 100 },
      ],
    });
  });

  it("caps maxResults at 50", async () => {
    providerGetDrafts.mockResolvedValue([]);

    await listDrafts(context, { maxResults: 500 });

    expect(providerGetDrafts).toHaveBeenCalledWith({ maxResults: 50 });
  });
});

describe("getDraftDetail", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.emailAccount.findUnique.mockResolvedValue(googleAccount as never);
  });

  it("distinguishes a draft a human sent from one they binned", async () => {
    providerGetDraft.mockResolvedValue(null);
    providerGetDraftStatus.mockResolvedValue({
      status: "sent",
      messageId: "msg-9",
      threadId: "thread-1",
    });

    const sent = await getDraftDetail(context, { draftId: "r-123" });

    expect(sent).toMatchObject({
      found: false,
      status: "sent",
      messageId: "msg-9",
      webUrl:
        "https://mail.google.com/mail/u/?authuser=me%40gmail.com#all/thread-1",
    });

    providerGetDraftStatus.mockResolvedValue({ status: "deleted" });

    const deleted = await getDraftDetail(context, { draftId: "r-123" });

    expect(deleted).toMatchObject({ found: false, status: "deleted" });
    expect(deleted).not.toHaveProperty("messageId", expect.anything());
  });

  it("forwards threadId so Gmail can resolve a removed draft record", async () => {
    providerGetDraft.mockResolvedValue(null);
    providerGetDraftStatus.mockResolvedValue({ status: "unknown" });

    await getDraftDetail(context, { draftId: "r-123", threadId: "thread-1" });

    expect(providerGetDraftStatus).toHaveBeenCalledWith("r-123", "thread-1");
  });

  it("reports status draft while it is still unsent", async () => {
    providerGetDraft.mockResolvedValue({
      id: "msg-1",
      draftId: "r-123",
      threadId: "thread-1",
      subject: "Hi",
      date: "2026-09-01",
      snippet: "",
      headers: { to: "a@example.com" },
      textPlain: "hello",
    });

    const result = await getDraftDetail(context, { draftId: "r-123" });

    expect(result).toMatchObject({ found: true, status: "draft" });
    expect(providerGetDraftStatus).not.toHaveBeenCalled();
  });
});

describe("deleteDraft", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.emailAccount.findUnique.mockResolvedValue(googleAccount as never);
  });

  it("deletes an existing draft", async () => {
    providerGetDraft.mockResolvedValue({ id: "msg-1", draftId: "r-123" });

    const result = await deleteDraft(context, { draftId: "r-123" });

    expect(providerDeleteDraft).toHaveBeenCalledWith("r-123");
    expect(result.success).toBe(true);
  });

  it("does not call the provider when the draft is already gone", async () => {
    providerGetDraft.mockResolvedValue(null);

    const result = await deleteDraft(context, { draftId: "r-123" });

    expect(providerDeleteDraft).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
  });

  describe("with the approval gate on", () => {
    const draft = {
      id: "msg-1",
      draftId: "r-123",
      subject: "s".repeat(80),
      headers: {
        to: "Adam <adam@example.com>",
        cc: "beth@example.com",
      },
      textPlain: "private words",
    };

    beforeEach(() => {
      vi.mocked(isApprovalGateRequired).mockReturnValue(true);
      providerGetDraft.mockResolvedValue(draft);
    });
    afterEach(() => {
      vi.mocked(isApprovalGateRequired).mockReturnValue(false);
    });

    it("deletes an approved draft and keeps addresses and body off the card", async () => {
      vi.mocked(dharahilClient.runApprovalLoop).mockResolvedValue({
        action: "APPROVED",
      });

      const result = await deleteDraft(context, { draftId: "r-123" });

      expect(result.success).toBe(true);
      expect(providerDeleteDraft).toHaveBeenCalledWith("r-123");
      const [request] = vi.mocked(dharahilClient.runApprovalLoop).mock.calls[0];
      expect(request.cardArgs).toMatchObject({
        to: "ad***@example.com",
        subject: `${"s".repeat(60)}…`,
        body: "13 characters",
      });
      expect(JSON.stringify(request.cardArgs)).not.toMatch(
        /adam@|beth@|me@gmail|private words/,
      );
    });

    it("keeps the draft when denied", async () => {
      vi.mocked(dharahilClient.runApprovalLoop).mockResolvedValue({
        action: "REJECTED",
      });

      await expect(deleteDraft(context, { draftId: "r-123" })).rejects.toThrow(
        "denied by human reviewer",
      );
      expect(providerDeleteDraft).not.toHaveBeenCalled();
    });

    it("does not ask for approval when the draft is not found", async () => {
      providerGetDraft.mockResolvedValue(null);

      await deleteDraft(context, { draftId: "r-123" });

      expect(dharahilClient.runApprovalLoop).not.toHaveBeenCalled();
    });
  });
});

describe("sendDraft", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.emailAccount.findUnique.mockResolvedValue(googleAccount as never);
    providerSendDraft.mockResolvedValue({
      messageId: "msg-1",
      threadId: "thread-1",
    });
  });

  it("sends the saved draft and returns the sent ids", async () => {
    providerGetDraft.mockResolvedValue({ id: "msg-0", draftId: "r-123" });

    const result = await sendDraft(context, { draftId: "r-123" });

    expect(providerSendDraft).toHaveBeenCalledExactlyOnceWith("r-123");
    expect(result).toEqual({
      success: true,
      draftId: "r-123",
      messageId: "msg-1",
      threadId: "thread-1",
    });
  });

  it("sends nothing when the draft is gone", async () => {
    providerGetDraft.mockResolvedValue(null);

    const result = await sendDraft(context, { draftId: "r-123" });

    expect(providerSendDraft).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
  });
});

describe("sendEmail replying in a thread", () => {
  const reply = {
    to: ["a@example.com"],
    subject: "Re: Hi",
    body: "hello",
    replyToMessageId: "msg-0",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    prisma.emailAccount.findUnique.mockResolvedValue(googleAccount as never);
    providerSendEmailWithHtml.mockResolvedValue({
      messageId: "msg-1",
      threadId: "thread-1",
    });
  });

  it("passes the thread and threading headers to the provider", async () => {
    providerGetMessage.mockResolvedValue({
      threadId: "thread-1",
      headers: {
        "message-id": "<b@mail>",
        references: "<a@mail>",
      },
    });

    await sendEmail(context, reply);

    expect(providerGetMessage).toHaveBeenCalledWith("msg-0");
    expect(providerSendEmailWithHtml).toHaveBeenCalledWith(
      expect.objectContaining({
        replyToEmail: {
          threadId: "thread-1",
          headerMessageId: "<b@mail>",
          references: "<a@mail>",
          messageId: "msg-0",
        },
      }),
    );
  });

  it("sends nothing when the message cannot be loaded", async () => {
    providerGetMessage.mockRejectedValue(new Error("not found"));

    await expect(sendEmail(context, reply)).rejects.toThrow("nothing was sent");
    expect(providerSendEmailWithHtml).not.toHaveBeenCalled();
  });

  it("refuses to reply to an unsent draft, which the send would consume", async () => {
    providerGetMessage.mockResolvedValue({
      threadId: "thread-1",
      labelIds: ["DRAFT"],
      headers: {},
    });

    await expect(sendEmail(context, reply)).rejects.toThrow("unsent draft");
    expect(providerSendEmailWithHtml).not.toHaveBeenCalled();
  });
});

describe("send-as aliases", () => {
  const accounts = [
    { id: "account-broken", email: "old@gmail.com" },
    { id: "account-default", email: "admin@example.com" },
  ].map((account) => ({ ...account, account: { provider: "google" } }));
  const message = { to: ["a@example.com"], subject: "Hi", body: "hello" };

  beforeEach(() => {
    vi.clearAllMocks();
    providerCreateDraft.mockResolvedValue({ id: "draft-1", threadId: "t-1" });
    providerSendEmailWithHtml.mockResolvedValue({
      messageId: "msg-1",
      threadId: "t-1",
    });
    providerGetDraft.mockResolvedValue(null);
    providerGetDrafts.mockResolvedValue([]);
    prisma.emailAccount.findFirst.mockResolvedValue(null);
    prisma.emailAccount.findMany.mockResolvedValue(accounts as never);
    prisma.emailAccount.findUnique.mockResolvedValue(accounts[1] as never);
    gmailSendAsList.mockImplementation(async (emailAccountId: string) => {
      if (emailAccountId === "account-broken") throw new Error("revoked");
      return {
        data: {
          sendAs: [
            { sendAsEmail: "admin@example.com", isPrimary: true },
            {
              sendAsEmail: "Contact@Alias.com",
              displayName: "Acme, Inc.",
              verificationStatus: "accepted",
            },
            { sendAsEmail: "bare@alias.com" },
            {
              sendAsEmail: "pending@alias.com",
              verificationStatus: "pending",
            },
          ],
        },
      };
    });
  });

  it("drafts, updates and sends from an alias through its parent account", async () => {
    const from = '"Acme, Inc." <Contact@Alias.com>';

    await createDraft(context, { ...message, from: "contact@alias.com" });
    await updateDraft(context, {
      draftId: "draft-1",
      from: "contact@alias.com",
    });
    await sendEmail(context, { ...message, from: "contact@alias.com" });

    expect(createEmailProvider).toHaveBeenCalledWith(
      expect.objectContaining({ emailAccountId: "account-default" }),
    );
    expect(providerCreateDraft).toHaveBeenCalledWith(
      expect.objectContaining({ from }),
    );
    expect(providerUpdateDraft).toHaveBeenCalledWith(
      "draft-1",
      expect.objectContaining({ from }),
    );
    expect(providerSendEmailWithHtml).toHaveBeenCalledWith(
      expect.objectContaining({ from }),
    );
  });

  it("uses the bare alias when it has no display name", async () => {
    await createDraft(context, { ...message, from: "bare@alias.com" });

    expect(providerCreateDraft).toHaveBeenCalledWith(
      expect.objectContaining({ from: "bare@alias.com" }),
    );
  });

  it("sends a draft from the parent account named by alias", async () => {
    providerGetDraft.mockResolvedValue({ id: "msg-0", draftId: "r-123" });
    providerSendDraft.mockResolvedValue({ messageId: "m", threadId: "t" });

    await sendDraft(context, { draftId: "r-123", from: "contact@alias.com" });

    expect(createEmailProvider).toHaveBeenCalledWith(
      expect.objectContaining({ emailAccountId: "account-default" }),
    );
    expect(providerSendDraft).toHaveBeenCalledExactlyOnceWith("r-123");
  });

  it("lets draft reads pick the parent account by alias", async () => {
    const result = await listDrafts(context, { from: "bare@alias.com" });

    expect(result.account).toBe("admin@example.com");
  });

  it.each([
    "pending@alias.com",
    "nobody@alias.com",
  ])("refuses %s with the account error", async (from) => {
    await expect(createDraft(context, { ...message, from })).rejects.toThrow(
      `Email account '${from}' not found. You must use one of your configured accounts: old@gmail.com, admin@example.com`,
    );
    expect(providerCreateDraft).not.toHaveBeenCalled();
  });

  it("makes no sendAs call for a linked account", async () => {
    prisma.emailAccount.findFirst.mockResolvedValue({
      id: "account-default",
    } as never);

    await createDraft(context, { ...message, from: "admin@example.com" });

    expect(gmailSendAsList).not.toHaveBeenCalled();
    expect(providerCreateDraft.mock.calls[0]![0]).not.toHaveProperty("from");
  });

  it("lists verified aliases, with none for a failing account", async () => {
    const result = await listEmailAccounts(context, {});

    expect(result.accounts.map((account) => account.aliases)).toEqual([
      [],
      [
        { email: "Contact@Alias.com", displayName: "Acme, Inc." },
        { email: "bare@alias.com", displayName: undefined },
      ],
    ]);
  });
});

describe("getAttachment", () => {
  const pdfBytes = Buffer.from("%PDF-1.7 locked statement");

  beforeEach(() => {
    vi.clearAllMocks();
    prisma.emailAccount.findFirst.mockResolvedValue(googleAccount as never);
    gmailMessagesGet.mockResolvedValue({
      data: gmailMessageWithAttachment({ attachmentId: "att-1", size: 1024 }),
    });
    gmailAttachmentsGet.mockResolvedValue({
      data: { data: pdfBytes.toString("base64url") },
    });
  });

  it("returns the attachment bytes as base64 without touching the message", async () => {
    const result = await getAttachment(context, {
      messageId: "msg-1",
      attachmentId: "att-1",
    });

    expect(result).toEqual({
      filename: "statement.pdf",
      mimeType: "application/pdf",
      size: pdfBytes.length,
      data: pdfBytes.toString("base64"),
    });
    expect(gmailAttachmentsGet).toHaveBeenCalledWith({
      userId: "me",
      messageId: "msg-1",
      id: "att-1",
    });
    expect(gmailMessagesModify).not.toHaveBeenCalled();
    expect(prisma.emailAccount.findFirst).toHaveBeenCalledWith({
      where: {
        id: "account-default",
        OR: [{ userId: "user-1" }, { shares: { some: { userId: "user-1" } } }],
      },
      include: { account: true },
    });
  });

  it("refuses an attachment advertised over 15 MB without downloading it", async () => {
    gmailMessagesGet.mockResolvedValue({
      data: gmailMessageWithAttachment({
        attachmentId: "att-1",
        size: 16 * 1024 * 1024,
      }),
    });

    await expect(
      getAttachment(context, { messageId: "msg-1", attachmentId: "att-1" }),
    ).rejects.toThrow("over the 15 MB get_attachment limit");
    expect(gmailAttachmentsGet).not.toHaveBeenCalled();
  });

  it("still enforces the limit on the downloaded bytes when the id has rotated", async () => {
    gmailAttachmentsGet.mockResolvedValue({
      data: { data: Buffer.alloc(15 * 1024 * 1024 + 1).toString("base64url") },
    });

    await expect(
      getAttachment(context, { messageId: "msg-1", attachmentId: "att-old" }),
    ).rejects.toThrow("over the 15 MB get_attachment limit");
  });

  it("matches by downloaded size when the id has rotated", async () => {
    gmailMessagesGet.mockResolvedValue({
      data: gmailMessageWithAttachments([
        { filename: "other.pdf", attachmentId: "att-2", size: 1 },
        {
          filename: "statement.pdf",
          attachmentId: "att-1",
          size: pdfBytes.length,
        },
      ]),
    });

    const result = await getAttachment(context, {
      messageId: "msg-1",
      attachmentId: "att-old",
    });

    expect(result.filename).toBe("statement.pdf");
    expect(result.data).toBe(pdfBytes.toString("base64"));
    expect(gmailMessagesGet).toHaveBeenCalledTimes(1);
  });

  it("returns no filename when two attachments have the same size", async () => {
    gmailMessagesGet.mockResolvedValue({
      data: gmailMessageWithAttachments([
        { filename: "a.pdf", attachmentId: "att-1", size: pdfBytes.length },
        { filename: "b.pdf", attachmentId: "att-2", size: pdfBytes.length },
      ]),
    });

    const result = await getAttachment(context, {
      messageId: "msg-1",
      attachmentId: "att-old",
    });

    expect(result.filename).toBeUndefined();
    expect(result.data).toBe(pdfBytes.toString("base64"));
  });

  it("returns the file in chunks that join back to the original", async () => {
    const bytes = Buffer.alloc(100_000, "abc");
    gmailAttachmentsGet.mockResolvedValue({
      data: { data: bytes.toString("base64url") },
    });
    const read = async (params: { offset?: number; length?: number }) => {
      const result = await getAttachment(context, {
        messageId: "msg-1",
        attachmentId: "att-1",
        ...params,
      });
      if (!("done" in result)) throw new Error("Expected a chunk");
      return result;
    };

    const chunks = [
      await read({ offset: 0 }),
      await read({ offset: 49_152, length: 1_000_000 }),
      await read({ offset: 98_304 }),
    ];

    expect(chunks.map((c) => [c.length, c.done, c.size])).toEqual([
      [49_152, false, 100_000],
      [49_152, false, 100_000],
      [1696, true, 100_000],
    ]);
    expect(
      Buffer.concat(chunks.map((c) => Buffer.from(c.data, "base64"))),
    ).toEqual(bytes);
    expect(await read({ length: 10 })).toMatchObject({ offset: 0, length: 10 });
    expect(await read({ offset: 200_000 })).toMatchObject({
      length: 0,
      data: "",
      done: true,
    });
    await expect(read({ offset: -1 })).rejects.toThrow("offset must be");
    await expect(read({ length: 0 })).rejects.toThrow("length must be");
  });

  it("links to an attachment without downloading it", async () => {
    const result = await getAttachmentLink(context, {
      messageId: "msg-1",
      attachmentId: "att-1",
    });

    expect(result).toMatchObject({
      filename: "statement.pdf",
      mimeType: "application/pdf",
      size: 1024,
    });
    expect(result.url).toContain("/api/mcp-attachment/");
    expect(Date.parse(result.expiresAt)).toBeGreaterThan(Date.now());
    expect(gmailAttachmentsGet).not.toHaveBeenCalled();
    expect(redis.set).toHaveBeenCalledWith(
      expect.stringMatching(/^mcp-attachment-link:[0-9a-f]{64}$/),
      expect.objectContaining({
        userId: "user-1",
        emailAccountId: "account-default",
        attachmentId: "att-1",
      }),
      { ex: 3600 },
    );
  });

  it("describes the only attachment when the id differs", async () => {
    const result = await getAttachmentLink(context, {
      messageId: "msg-1",
      attachmentId: "att-old",
    });

    expect(result).toMatchObject({
      filename: "statement.pdf",
      mimeType: "application/pdf",
      size: 1024,
    });
    expect(gmailAttachmentsGet).not.toHaveBeenCalled();
  });

  it("downloads once to match by size when the id differs", async () => {
    gmailMessagesGet.mockResolvedValue({
      data: gmailMessageWithAttachments([
        { filename: "other.pdf", attachmentId: "att-2", size: 1 },
        {
          filename: "statement.pdf",
          attachmentId: "att-1",
          size: pdfBytes.length,
        },
      ]),
    });

    const result = await getAttachmentLink(context, {
      messageId: "msg-1",
      attachmentId: "att-old",
    });

    expect(result).toMatchObject({
      filename: "statement.pdf",
      mimeType: "application/pdf",
      size: pdfBytes.length,
    });
    expect(gmailAttachmentsGet).toHaveBeenCalledTimes(1);
    expect(redis.set).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        attachmentId: "att-old",
        filename: "statement.pdf",
        mimeType: "application/pdf",
      }),
      { ex: 3600 },
    );
  });

  it("says why there is no link when Redis is not configured", async () => {
    vi.mocked(isRedisConfigured).mockReturnValueOnce(false);

    await expect(
      getAttachmentLink(context, {
        messageId: "msg-1",
        attachmentId: "att-1",
      }),
    ).rejects.toThrow("no Redis");
  });

  it("refuses a non-Gmail account clearly", async () => {
    prisma.emailAccount.findFirst.mockResolvedValue({
      id: "account-outlook",
      email: "me@outlook.com",
      account: { provider: "microsoft" },
    } as never);

    await expect(
      getAttachment(context, {
        messageId: "msg-1",
        attachmentId: "att-1",
        emailAccountId: "account-outlook",
      }),
    ).rejects.toThrow("get_attachment supports Gmail accounts only");
    expect(gmailAttachmentsGet).not.toHaveBeenCalled();
  });
});

function gmailMessageWithAttachment({
  attachmentId,
  size,
}: {
  attachmentId: string;
  size: number;
}) {
  return gmailMessageWithAttachments([
    { filename: "statement.pdf", attachmentId, size },
  ]);
}

function gmailMessageWithAttachments(
  files: { filename: string; attachmentId: string; size: number }[],
) {
  return {
    id: "msg-1",
    threadId: "thread-1",
    payload: {
      mimeType: "multipart/mixed",
      headers: [{ name: "Subject", value: "Statement" }],
      parts: files.map(({ filename, attachmentId, size }, index) => ({
        partId: String(index + 1),
        mimeType: "application/pdf",
        filename,
        headers: [],
        body: { attachmentId, size },
      })),
    },
  };
}
