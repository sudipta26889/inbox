import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ActionType,
  AttachmentSourceType,
  MessagingMessageStatus,
} from "@/generated/prisma/enums";
import { createMockEmailProvider } from "@/utils/__mocks__/email-provider";
import { runActionFunction } from "@/utils/ai/actions";
import {
  resolveDraftAttachments,
  selectDraftAttachmentsForRule,
} from "@/utils/attachments/draft-attachments";
import {
  getMessagingRuleNotificationResult,
  sendMessagingRuleNotification,
} from "@/utils/messaging/rule-notifications";
import { handlePreviousDraftDeletion } from "@/utils/ai/choose-rule/draft-management";
import { sendColdEmailNotification } from "@/utils/cold-email/send-notification";
import type { ParsedMessage } from "@/utils/types";
import prisma from "@/utils/prisma";
import { createScheduledAction } from "@/utils/scheduled-actions/scheduler";
import { callMcpTool } from "@/utils/mcp/call-tool";
import { createTestLogger } from "@/__tests__/helpers";
import { executeHomeAssistantAction } from "@/utils/home-assistant";
import {
  getRemoteAgentUrls,
  resolveA2aEndpoint,
  sendA2aMessage,
} from "@/utils/a2a-client";
import { dharahilClient } from "@/utils/dharahil/client";
import { isApprovalGateRequired } from "@/utils/dharahil/required";
import { ApprovalNotGrantedError } from "@/utils/dharahil/require-approval";
import { callWebhook } from "@/utils/outbound-webhook/call-webhook";
import { executeCreateTaskAction } from "@/utils/ai/actions/create-task";

const { mockEnv, mockIsIntegrationActionEnabledForUserId } = vi.hoisted(() => ({
  mockEnv: {
    deleteEmailActionEnabled: true,
    autoDraftDisabled: false,
    emailSendEnabled: true,
    webhookActionEnabled: true,
  },
  mockIsIntegrationActionEnabledForUserId: vi.fn().mockResolvedValue(true),
}));

vi.mock("@/env", () => ({
  env: {
    get NEXT_PUBLIC_DELETE_EMAIL_ACTION_ENABLED() {
      return mockEnv.deleteEmailActionEnabled;
    },
    get NEXT_PUBLIC_AUTO_DRAFT_DISABLED() {
      return mockEnv.autoDraftDisabled;
    },
    get NEXT_PUBLIC_WEBHOOK_ACTION_ENABLED() {
      return mockEnv.webhookActionEnabled;
    },
    get NEXT_PUBLIC_EMAIL_SEND_ENABLED() {
      return mockEnv.emailSendEnabled;
    },
  },
}));

vi.mock("@/utils/dharahil/required", () => ({
  isApprovalGateRequired: vi.fn(() => false),
}));
vi.mock("@/utils/dharahil/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/dharahil/client")>()),
  dharahilClient: {
    runApprovalLoop: vi.fn(),
    wasDenied: vi.fn((d: { action: string }) => d.action === "DENY"),
    shouldRevise: vi.fn(() => false),
    shouldProceedUnedited: vi.fn(
      (d: { action: string }) => d.action === "APPROVED",
    ),
  },
}));
vi.mock("@/utils/outbound-webhook/call-webhook", () => ({
  callWebhook: vi.fn(),
}));
vi.mock("@/utils/ai/actions/create-task", () => ({
  executeCreateTaskAction: vi.fn(),
}));

vi.mock("@/utils/mcp/call-tool", () => ({
  callMcpTool: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/utils/integration-action.server", () => ({
  isIntegrationActionEnabledForUserId: mockIsIntegrationActionEnabledForUserId,
}));

vi.mock("@/utils/attachments/draft-attachments", () => ({
  resolveDraftAttachments: vi.fn().mockResolvedValue([]),
  selectDraftAttachmentsForRule: vi.fn().mockResolvedValue({
    selectedAttachments: [],
    attachmentContext: null,
  }),
}));

vi.mock("@/utils/messaging/rule-notifications", () => ({
  getMessagingRuleNotificationResult: vi.fn().mockResolvedValue({
    delivered: true,
    kind: "interactive",
  }),
  sendMessagingRuleNotification: vi.fn().mockResolvedValue(true),
}));

vi.mock("@/utils/ai/choose-rule/draft-management", () => ({
  handlePreviousDraftDeletion: vi.fn().mockResolvedValue({
    shouldCreateDraft: true,
  }),
}));

vi.mock("@/utils/cold-email/send-notification", () => ({
  sendColdEmailNotification: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock("@/utils/home-assistant", () => ({
  executeHomeAssistantAction: vi.fn(),
}));
vi.mock("@/utils/a2a-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/a2a-client")>()),
  getRemoteAgentUrls: vi.fn(() => []),
  resolveA2aEndpoint: vi.fn(async (url: string) => `${url}/a2a`),
  sendA2aMessage: vi.fn().mockResolvedValue({ taskId: "task-1" }),
}));

vi.mock("@/utils/scheduled-actions/scheduler", () => ({
  createScheduledAction: vi.fn().mockResolvedValue({ id: "scheduled-1" }),
}));

vi.mock("@/utils/prisma", () => ({
  default: {
    scheduledAction: { count: vi.fn().mockResolvedValue(0) },
    executedAction: {
      update: vi.fn().mockResolvedValue({}),
    },
    rule: { findUnique: vi.fn() },
    user: { findUnique: vi.fn() },
    mcpConnection: {
      findFirst: vi.fn().mockResolvedValue({ id: "connection-1" }),
    },
  },
}));

describe("runActionFunction", () => {
  const logger = createTestLogger();
  const emailAccount = {
    email: "user@example.com",
    id: "account-1",
    userId: "user-1",
  };
  const email = {
    id: "message-1",
    threadId: "thread-1",
    headers: {
      from: "sender@example.com",
      to: "user@example.com",
      subject: "Property documents",
      date: "2026-01-01T12:00:00.000Z",
      "message-id": "<message-1@example.com>",
    },
    textPlain: "Please send the lease packet.",
    textHtml: "<p>Please send the lease packet.</p>",
    snippet: "",
    attachments: [],
    internalDate: "1700000000000",
  } as ParsedMessage;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.executedAction.update).mockResolvedValue({});
    vi.mocked(getMessagingRuleNotificationResult).mockResolvedValue({
      delivered: true,
      kind: "interactive",
    });
    vi.mocked(sendMessagingRuleNotification).mockResolvedValue(true);
    vi.mocked(handlePreviousDraftDeletion).mockResolvedValue({
      shouldCreateDraft: true,
    });
  });

  it("passes resolved drive attachments into draft creation", async () => {
    const client = createMockEmailProvider();

    vi.mocked(resolveDraftAttachments).mockResolvedValue([
      {
        filename: "lease.pdf",
        content: Buffer.from("pdf"),
        contentType: "application/pdf",
      },
    ]);

    await runActionFunction({
      client,
      email,
      action: {
        id: "action-1",
        type: ActionType.DRAFT_EMAIL,
        content: "Attached the requested PDF.",
        selectedAttachments: [
          {
            driveConnectionId: "drive-1",
            fileId: "file-1",
            filename: "lease.pdf",
            mimeType: "application/pdf",
            reason: "Matched the requested property",
          },
        ],
      },
      emailAccount,
      executedRule: {
        id: "executed-rule-1",
        threadId: "thread-1",
        emailAccountId: "account-1",
        ruleId: "rule-1",
      } as any,
      logger,
    });

    expect(resolveDraftAttachments).toHaveBeenCalledWith({
      emailAccountId: "account-1",
      userId: "user-1",
      selectedAttachments: [
        {
          driveConnectionId: "drive-1",
          fileId: "file-1",
          filename: "lease.pdf",
          mimeType: "application/pdf",
          reason: "Matched the requested property",
        },
      ],
      logger: expect.anything(),
    });

    expect(client.draftEmail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        content: "Attached the requested PDF.",
        attachments: [
          expect.objectContaining({
            filename: "lease.pdf",
            contentType: "application/pdf",
          }),
        ],
      }),
      emailAccount.email,
    );
  });

  it("skips draft attachments when no selected attachments were persisted", async () => {
    const client = createMockEmailProvider();

    await runActionFunction({
      client,
      email,
      action: {
        id: "action-1",
        type: ActionType.DRAFT_EMAIL,
        content: "Attached the requested PDF.",
      },
      emailAccount,
      executedRule: {
        id: "executed-rule-1",
        threadId: "thread-1",
        emailAccountId: "account-1",
        ruleId: "rule-1",
      } as any,
      logger,
    });

    expect(selectDraftAttachmentsForRule).not.toHaveBeenCalled();
    expect(resolveDraftAttachments).not.toHaveBeenCalled();
    expect(client.draftEmail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        content: "Attached the requested PDF.",
        attachments: [],
      }),
      emailAccount.email,
    );
  });

  it("skips mailbox draft creation when preserving an existing edited draft", async () => {
    const client = createMockEmailProvider();
    vi.mocked(handlePreviousDraftDeletion).mockResolvedValueOnce({
      shouldCreateDraft: false,
      existingDraftId: "draft-1",
      reason: "modified",
    });

    const result = await runActionFunction({
      client,
      email,
      action: {
        id: "action-1",
        type: ActionType.DRAFT_EMAIL,
        content: "Replacement draft.",
      },
      emailAccount,
      executedRule: {
        id: "executed-rule-1",
        threadId: "thread-1",
        emailAccountId: "account-1",
        ruleId: "rule-1",
      } as any,
      logger,
    });

    expect(result).toEqual({ draftId: "" });
    expect(resolveDraftAttachments).not.toHaveBeenCalled();
    expect(client.draftEmail).not.toHaveBeenCalled();
  });

  it("sends chat drafts through the messaging notification path", async () => {
    const client = createMockEmailProvider();

    const result = await runActionFunction({
      client,
      email,
      action: {
        id: "action-1",
        type: ActionType.DRAFT_MESSAGING_CHANNEL,
        messagingChannelId: "channel-1",
        content: "Draft in chat",
      },
      emailAccount,
      executedRule: {
        id: "executed-rule-1",
        threadId: "thread-1",
        emailAccountId: "account-1",
        ruleId: "rule-1",
      } as any,
      logger,
    });

    expect(sendMessagingRuleNotification).toHaveBeenCalledWith({
      executedActionId: "action-1",
      email,
      logger: expect.anything(),
    });
    expect(result).toEqual({ success: true });
    expect(client.draftEmail).not.toHaveBeenCalled();
  });

  it("keeps legacy messaging-targeted mailbox drafts on the Slack notification path", async () => {
    const client = createMockEmailProvider();

    await runActionFunction({
      client,
      email,
      action: {
        id: "action-1",
        type: ActionType.DRAFT_EMAIL,
        messagingChannelId: "channel-1",
        content: "Draft in chat",
      },
      emailAccount,
      executedRule: {
        id: "executed-rule-1",
        threadId: "thread-1",
        emailAccountId: "account-1",
        ruleId: "rule-1",
        actionItems: [{ type: ActionType.DRAFT_EMAIL }],
      } as any,
      logger,
    });

    expect(client.draftEmail).not.toHaveBeenCalled();
  });

  it("falls back to mailbox drafts when legacy chat delivery is unavailable", async () => {
    const client = createMockEmailProvider();
    vi.mocked(getMessagingRuleNotificationResult).mockResolvedValueOnce({
      delivered: false,
      kind: "none",
    });

    await runActionFunction({
      client,
      email,
      action: {
        id: "action-1",
        type: ActionType.DRAFT_EMAIL,
        messagingChannelId: "channel-1",
        content: "Draft in chat",
      },
      emailAccount,
      executedRule: {
        id: "executed-rule-1",
        threadId: "thread-1",
        emailAccountId: "account-1",
        ruleId: "rule-1",
        actionItems: [{ type: ActionType.DRAFT_EMAIL }],
      } as any,
      logger,
    });

    expect(client.draftEmail).toHaveBeenCalled();
  });

  it("still creates mailbox drafts when linked providers only send a view-only message", async () => {
    const client = createMockEmailProvider();
    vi.mocked(getMessagingRuleNotificationResult).mockResolvedValueOnce({
      delivered: true,
      kind: "view_only",
    });

    await runActionFunction({
      client,
      email,
      action: {
        id: "action-1",
        type: ActionType.DRAFT_EMAIL,
        messagingChannelId: "channel-1",
        content: "Draft in chat",
      },
      emailAccount,
      executedRule: {
        id: "executed-rule-1",
        threadId: "thread-1",
        emailAccountId: "account-1",
        ruleId: "rule-1",
        actionItems: [{ type: ActionType.DRAFT_EMAIL }],
      } as any,
      logger,
    });

    expect(client.draftEmail).toHaveBeenCalled();
  });

  it("marks chat draft actions failed when delivery cannot be completed", async () => {
    const client = createMockEmailProvider();
    vi.mocked(sendMessagingRuleNotification).mockResolvedValueOnce(false);

    const result = await runActionFunction({
      client,
      email,
      action: {
        id: "action-1",
        type: ActionType.DRAFT_MESSAGING_CHANNEL,
        messagingChannelId: "channel-1",
        content: "Draft in chat",
      },
      emailAccount,
      executedRule: {
        id: "executed-rule-1",
        threadId: "thread-1",
        emailAccountId: "account-1",
        ruleId: "rule-1",
      } as any,
      logger,
    });

    expect(result).toEqual({
      success: false,
      errorCode: "MESSAGING_DELIVERY_FAILED",
    });
    expect(prisma.executedAction.update).toHaveBeenCalledWith({
      where: { id: "action-1" },
      data: {
        messagingMessageStatus: MessagingMessageStatus.FAILED,
      },
    });
  });

  // Upstream's action options carry no userId; the HA credentials live on the
  // User, so the owner id must come from emailAccount.userId.
  it("runs HOME_ASSISTANT actions for the account owner with an object service payload", async () => {
    const result = await runActionFunction({
      client: createMockEmailProvider(),
      email,
      action: {
        id: "action-1",
        type: ActionType.HOME_ASSISTANT,
        haIntegrationType: "service_call",
        haServiceDomain: "notify",
        haServiceName: "mobile_app_phone",
        haServiceData: ["not", "an", "object"],
      },
      emailAccount,
      executedRule: {
        id: "executed-rule-1",
        threadId: "thread-1",
        emailAccountId: "account-1",
        ruleId: "rule-1",
      } as any,
      logger,
    });

    expect(result).toEqual({ success: true });
    expect(executeHomeAssistantAction).toHaveBeenCalledWith(
      emailAccount.userId,
      expect.objectContaining({ threadId: email.threadId }),
      expect.objectContaining({ ruleId: "rule-1" }),
      expect.anything(),
      expect.objectContaining({
        type: "service_call",
        serviceDomain: "notify",
        serviceData: undefined,
      }),
    );
  });

  it("sends NOTIFY_MESSAGING_CHANNEL actions through the messaging notification path", async () => {
    const client = createMockEmailProvider();

    const result = await runActionFunction({
      client,
      email,
      action: {
        id: "action-1",
        type: ActionType.NOTIFY_MESSAGING_CHANNEL,
        messagingChannelId: "channel-1",
      },
      emailAccount,
      executedRule: {
        id: "executed-rule-1",
        threadId: "thread-1",
        emailAccountId: "account-1",
        ruleId: "rule-1",
      } as any,
      logger,
    });

    expect(sendMessagingRuleNotification).toHaveBeenCalledWith({
      executedActionId: "action-1",
      email,
      logger: expect.anything(),
    });
    expect(result).toEqual({ success: true });
  });

  it("stars the matched message for STAR actions", async () => {
    const client = createMockEmailProvider();

    await runActionFunction({
      client,
      email,
      action: {
        id: "action-1",
        type: ActionType.STAR,
      },
      emailAccount,
      executedRule: {
        id: "executed-rule-1",
        threadId: "thread-1",
        emailAccountId: "account-1",
        ruleId: "rule-1",
      } as any,
      logger,
    });

    expect(client.starMessage).toHaveBeenCalledWith("message-1");
  });

  it("sends A2A_NOTIFY actions to every configured remote agent", async () => {
    vi.mocked(getRemoteAgentUrls).mockReturnValue(["http://mitra.test"]);

    const result = await runActionFunction({
      client: createMockEmailProvider(),
      email,
      action: { id: "action-1", type: ActionType.A2A_NOTIFY },
      emailAccount,
      executedRule: {
        id: "executed-rule-1",
        threadId: "thread-1",
        emailAccountId: "account-1",
        ruleId: "rule-1",
      } as any,
      logger,
    });

    expect(result).toEqual({ success: true });
    expect(resolveA2aEndpoint).toHaveBeenCalledWith("http://mitra.test");
    expect(sendA2aMessage).toHaveBeenCalledWith(
      "http://mitra.test/a2a",
      expect.objectContaining({
        data: expect.objectContaining({
          message_id: "message-1",
          thread_id: "thread-1",
          rule_id: "rule-1",
        }),
      }),
    );
  });

  describe("when every remote agent fails", () => {
    const executedRule = {
      id: "executed-rule-1",
      threadId: "thread-1",
      emailAccountId: "account-1",
      ruleId: "rule-1",
    } as any;

    function notify() {
      return runActionFunction({
        client: createMockEmailProvider(),
        email,
        action: { id: "action-1", type: ActionType.A2A_NOTIFY },
        emailAccount,
        executedRule,
        logger,
      });
    }

    beforeEach(() => {
      vi.mocked(getRemoteAgentUrls).mockReturnValue(["http://mitra.test"]);
      vi.mocked(sendA2aMessage).mockRejectedValue(new Error("timed out"));
      vi.mocked(prisma.scheduledAction.count).mockResolvedValue(0);
      vi.mocked(createScheduledAction).mockClear();
    });

    it("schedules one retry of just that action 45 minutes later and still reports the failure", async () => {
      const before = Date.now();
      const result = await notify();

      expect(result).toEqual({
        success: false,
        errorCode: "ALL_AGENTS_FAILED",
      });
      expect(createScheduledAction).toHaveBeenCalledTimes(1);
      const call = vi.mocked(createScheduledAction).mock.calls[0][0];
      expect(call).toMatchObject({
        executedRuleId: "executed-rule-1",
        messageId: "message-1",
        threadId: "thread-1",
        emailAccountId: "account-1",
        actionItem: expect.objectContaining({
          type: ActionType.A2A_NOTIFY,
          delayInMinutes: 45,
        }),
      });
      expect(call.scheduledFor.getTime() - before).toBeGreaterThanOrEqual(
        45 * 60_000 - 1000,
      );
      expect(call.scheduledFor.getTime() - before).toBeLessThan(46 * 60_000);
    });

    it("does not retry a second time", async () => {
      vi.mocked(prisma.scheduledAction.count).mockResolvedValue(1);

      const result = await notify();

      expect(result).toEqual({
        success: false,
        errorCode: "ALL_AGENTS_FAILED",
      });
      expect(createScheduledAction).not.toHaveBeenCalled();
    });

    it("does not retry when a peer accepted the message", async () => {
      vi.mocked(sendA2aMessage).mockResolvedValue({ taskId: "t" } as any);
      expect(await notify()).toEqual({ success: true });
      expect(createScheduledAction).not.toHaveBeenCalled();
    });

    it("still reports the failure when scheduling the retry fails", async () => {
      vi.mocked(createScheduledAction).mockRejectedValueOnce(
        new Error("db down"),
      );
      expect(await notify()).toEqual({
        success: false,
        errorCode: "ALL_AGENTS_FAILED",
      });
    });
  });

  it("fails A2A_NOTIFY actions when no remote agent is configured", async () => {
    vi.mocked(getRemoteAgentUrls).mockReturnValue([]);

    const result = await runActionFunction({
      client: createMockEmailProvider(),
      email,
      action: { id: "action-1", type: ActionType.A2A_NOTIFY },
      emailAccount,
      executedRule: { id: "executed-rule-1", ruleId: "rule-1" } as any,
      logger,
    });

    expect(result).toEqual({ success: false, errorCode: "NO_AGENT_URL" });
    expect(sendA2aMessage).not.toHaveBeenCalled();
    expect(createScheduledAction).not.toHaveBeenCalled();
  });

  it("marks notify messaging actions failed when missing a channel id", async () => {
    const client = createMockEmailProvider();

    const result = await runActionFunction({
      client,
      email,
      action: {
        id: "action-1",
        type: ActionType.NOTIFY_MESSAGING_CHANNEL,
        messagingChannelId: null,
      },
      emailAccount,
      executedRule: {
        id: "executed-rule-1",
        threadId: "thread-1",
        emailAccountId: "account-1",
        ruleId: "rule-1",
      } as any,
      logger,
    });

    expect(result).toEqual({
      success: false,
      errorCode: "MISSING_MESSAGING_CHANNEL",
    });
    expect(prisma.executedAction.update).toHaveBeenCalledWith({
      where: { id: "action-1" },
      data: {
        messagingMessageStatus: MessagingMessageStatus.FAILED,
      },
    });
  });

  it("passes static attachments into replies", async () => {
    const client = createMockEmailProvider();

    vi.mocked(resolveDraftAttachments).mockResolvedValue([
      {
        filename: "lease.pdf",
        content: Buffer.from("pdf"),
        contentType: "application/pdf",
      },
    ]);

    const result = await runActionFunction({
      client,
      email,
      action: {
        id: "action-1",
        type: ActionType.REPLY,
        content: "Attached.",
        staticAttachments: [
          {
            driveConnectionId: "drive-1",
            name: "lease.pdf",
            sourceId: "file-1",
            sourcePath: "/Docs",
            type: AttachmentSourceType.FILE,
          },
        ],
      },
      emailAccount,
      executedRule: {
        id: "executed-rule-1",
        threadId: "thread-1",
        emailAccountId: "account-1",
        ruleId: "rule-1",
      } as any,
      logger,
    });

    expect(resolveDraftAttachments).toHaveBeenCalledWith({
      emailAccountId: "account-1",
      userId: "user-1",
      selectedAttachments: [
        {
          driveConnectionId: "drive-1",
          fileId: "file-1",
          filename: "lease.pdf",
          mimeType: "application/pdf",
        },
      ],
      logger: expect.anything(),
    });
    expect(client.replyToEmail).toHaveBeenCalledWith(
      expect.anything(),
      "Attached.",
      expect.objectContaining({
        attachments: [
          expect.objectContaining({
            filename: "lease.pdf",
            contentType: "application/pdf",
          }),
        ],
      }),
    );
    expect(result).toEqual({ sentMessageIds: ["sent-msg1"] });
  });

  it("sends replies to the configured CC and BCC recipients", async () => {
    const client = createMockEmailProvider();

    await runActionFunction({
      client,
      email,
      action: {
        id: "action-1",
        type: ActionType.REPLY,
        content: "Thanks",
        cc: "manager@example.com",
        bcc: "archive@example.com",
      },
      emailAccount,
      executedRule: {
        id: "executed-rule-1",
        threadId: "thread-1",
        emailAccountId: "account-1",
        ruleId: "rule-1",
      } as any,
      logger,
    });

    expect(client.replyToEmail).toHaveBeenCalledWith(
      expect.anything(),
      "Thanks",
      expect.objectContaining({
        cc: "manager@example.com",
        bcc: "archive@example.com",
      }),
    );
  });

  // Rule reply content comes from buildDraftReplyBody (model text already
  // cleaned) or a user template; the user's signature HTML must survive.
  it("passes rule reply content with its signature HTML unchanged", async () => {
    const client = createMockEmailProvider();
    const content =
      'Thanks\n\n<div class="gmail_signature"><table><tr><td style="background:#eee">Me</td></tr></table></div>';

    await runActionFunction({
      client,
      email,
      action: { id: "action-1", type: ActionType.REPLY, content },
      emailAccount,
      executedRule: {
        id: "executed-rule-1",
        threadId: "thread-1",
        emailAccountId: "account-1",
        ruleId: "rule-1",
      } as any,
      logger,
    });

    expect(client.replyToEmail).toHaveBeenCalledWith(
      expect.anything(),
      content,
      expect.anything(),
    );
  });

  it("passes static attachments into sent emails", async () => {
    const client = createMockEmailProvider();

    vi.mocked(resolveDraftAttachments).mockResolvedValue([
      {
        filename: "quote.pdf",
        content: Buffer.from("pdf"),
        contentType: "application/pdf",
      },
    ]);

    const result = await runActionFunction({
      client,
      email,
      action: {
        id: "action-1",
        type: ActionType.SEND_EMAIL,
        to: "recipient@example.com",
        subject: "Quote",
        content: "Attached.",
        staticAttachments: [
          {
            driveConnectionId: "drive-1",
            name: "quote.pdf",
            sourceId: "file-2",
            sourcePath: "/Docs",
            type: AttachmentSourceType.FILE,
          },
        ],
      },
      emailAccount,
      executedRule: {
        id: "executed-rule-1",
        threadId: "thread-1",
        emailAccountId: "account-1",
        ruleId: "rule-1",
      } as any,
      logger,
    });

    expect(resolveDraftAttachments).toHaveBeenCalledWith({
      emailAccountId: "account-1",
      userId: "user-1",
      selectedAttachments: [
        {
          driveConnectionId: "drive-1",
          fileId: "file-2",
          filename: "quote.pdf",
          mimeType: "application/pdf",
        },
      ],
      logger: expect.anything(),
    });
    expect(client.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "recipient@example.com",
        subject: "Quote",
        messageText: "Attached.",
        attachments: [
          expect.objectContaining({
            filename: "quote.pdf",
            contentType: "application/pdf",
          }),
        ],
      }),
    );
    expect(result).toEqual({ sentMessageIds: ["sent-msg1"] });
  });

  describe("forward", () => {
    const executedRule = {
      id: "executed-rule-1",
      threadId: "thread-1",
      emailAccountId: "account-1",
      ruleId: "rule-1",
    } as any;

    it("removes message participants while forwarding to remaining recipients", async () => {
      const client = createMockEmailProvider();

      const result = await runActionFunction({
        client,
        email: {
          ...email,
          headers: {
            ...email.headers,
            cc: "Existing <existing@example.com>",
            bcc: "hidden@example.com",
          },
        },
        action: {
          id: "action-1",
          type: ActionType.FORWARD,
          to: "Sender <SENDER@example.com>, user@example.com, Archive <archive@example.com>",
          cc: "existing@example.com, Reviewer <reviewer@example.com>",
          bcc: "hidden@example.com, auditor@example.com",
        },
        emailAccount,
        executedRule,
        logger,
      });

      expect(client.forwardEmail).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          to: "Archive <archive@example.com>",
          cc: "Reviewer <reviewer@example.com>",
          bcc: "auditor@example.com",
        }),
      );
      expect(result).toEqual({ sentMessageIds: ["sent-msg1"] });
    });

    it("skips forwarding when every configured recipient is already on the message", async () => {
      const client = createMockEmailProvider();

      const result = await runActionFunction({
        client,
        email,
        action: {
          id: "action-1",
          type: ActionType.FORWARD,
          to: "Sender <SENDER@example.com>, user@example.com",
        },
        emailAccount,
        executedRule,
        logger,
      });

      expect(result).toEqual({
        skipped: true,
        reason: "NO_NEW_FORWARD_RECIPIENTS",
      });
      expect(client.forwardEmail).not.toHaveBeenCalled();
    });

    it("promotes a new CC recipient when every primary recipient is already on the message", async () => {
      const client = createMockEmailProvider();

      await runActionFunction({
        client,
        email,
        action: {
          id: "action-1",
          type: ActionType.FORWARD,
          to: "sender@example.com",
          cc: "Reviewer <reviewer@example.com>, auditor@example.com",
        },
        emailAccount,
        executedRule,
        logger,
      });

      expect(client.forwardEmail).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          to: "Reviewer <reviewer@example.com>",
          cc: "auditor@example.com",
        }),
      );
    });

    it("forwards separately to new BCC recipients when no visible recipient remains", async () => {
      const client = createMockEmailProvider();

      await runActionFunction({
        client,
        email,
        action: {
          id: "action-1",
          type: ActionType.FORWARD,
          to: "sender@example.com",
          bcc: "Reviewer <reviewer@example.com>, auditor@example.com",
        },
        emailAccount,
        executedRule,
        logger,
      });

      expect(client.forwardEmail).toHaveBeenCalledTimes(2);
      expect(client.forwardEmail).toHaveBeenNthCalledWith(
        1,
        expect.anything(),
        expect.objectContaining({
          to: "Reviewer <reviewer@example.com>",
        }),
      );
      expect(client.forwardEmail).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        expect.objectContaining({
          to: "auditor@example.com",
        }),
      );
      expect(client.forwardEmail.mock.calls[0]?.[1]).not.toHaveProperty("bcc");
      expect(client.forwardEmail.mock.calls[1]?.[1]).not.toHaveProperty("bcc");
    });

    it("preserves successful BCC message IDs when a later send fails", async () => {
      const client = createMockEmailProvider();
      vi.mocked(client.forwardEmail)
        .mockResolvedValueOnce({ messageId: "sent-message-1" })
        .mockRejectedValueOnce(new Error("Second send failed"));

      await expect(
        runActionFunction({
          client,
          email,
          action: {
            id: "action-1",
            type: ActionType.FORWARD,
            to: "sender@example.com",
            bcc: "first@example.com, second@example.com",
          },
          emailAccount,
          executedRule,
          logger,
        }),
      ).rejects.toMatchObject({
        message: "Second send failed",
        sentMessageIds: ["sent-message-1"],
      });
    });

    it("forwards when every recipient is new to the message", async () => {
      const client = createMockEmailProvider();

      await runActionFunction({
        client,
        email,
        action: {
          id: "action-1",
          type: ActionType.FORWARD,
          to: "archive@example.com",
          cc: "reviewer@example.com",
        },
        emailAccount,
        executedRule,
        logger,
      });

      expect(client.forwardEmail).toHaveBeenCalledOnce();
    });
  });

  it("does not try to resolve attachments when drafts have no selected attachments", async () => {
    const client = createMockEmailProvider();

    await runActionFunction({
      client,
      email,
      action: {
        id: "action-1",
        type: ActionType.DRAFT_EMAIL,
        content: "No attachments.",
      },
      emailAccount,
      executedRule: {
        id: "executed-rule-1",
        threadId: "thread-1",
        emailAccountId: "account-1",
        ruleId: "rule-1",
      } as any,
      logger,
    });

    expect(resolveDraftAttachments).not.toHaveBeenCalled();
    expect(client.draftEmail).toHaveBeenCalled();
  });

  it("trashes the thread when delete action is enabled", async () => {
    mockEnv.deleteEmailActionEnabled = true;
    const client = createMockEmailProvider();

    await runActionFunction({
      client,
      email,
      action: {
        id: "action-1",
        type: ActionType.DELETE,
      },
      emailAccount,
      executedRule: {
        id: "executed-rule-1",
        threadId: "thread-1",
        emailAccountId: "account-1",
        ruleId: "rule-1",
      } as any,
      logger,
    });

    expect(client.trashThread).toHaveBeenCalledWith(
      "thread-1",
      emailAccount.email,
      "automation",
    );
  });

  it("skips delete action when delete email actions are disabled", async () => {
    mockEnv.deleteEmailActionEnabled = false;
    const client = createMockEmailProvider();

    await runActionFunction({
      client,
      email,
      action: {
        id: "action-1",
        type: ActionType.DELETE,
      },
      emailAccount,
      executedRule: {
        id: "executed-rule-1",
        threadId: "thread-1",
        emailAccountId: "account-1",
        ruleId: "rule-1",
      } as any,
      logger,
    });

    expect(client.trashThread).not.toHaveBeenCalled();
  });

  describe("notify sender", () => {
    const runNotifySender = (from: string) =>
      runActionFunction({
        client: createMockEmailProvider(),
        email: { ...email, headers: { ...email.headers, from } },
        action: { id: "action-1", type: ActionType.NOTIFY_SENDER },
        emailAccount,
        executedRule: {
          id: "executed-rule-1",
          threadId: "thread-1",
          emailAccountId: "account-1",
          ruleId: "rule-1",
        } as any,
        logger,
      });

    it("notifies an external sender", async () => {
      await runNotifySender("outreach@vendor.com");

      expect(sendColdEmailNotification).toHaveBeenCalledWith(
        expect.objectContaining({ senderEmail: "outreach@vendor.com" }),
      );
    });

    it.each([
      ["a colleague on the account owner's domain", "ceo@example.com"],
      ["the account owner", "user@example.com"],
    ])("does not notify %s", async (_name, from) => {
      const result = await runNotifySender(from);

      expect(sendColdEmailNotification).not.toHaveBeenCalled();
      expect(result).toEqual({ skipped: true, reason: "INTERNAL_SENDER" });
    });
  });

  describe("integration", () => {
    const integrationAction = {
      id: "action-1",
      type: ActionType.INTEGRATION,
      integrationName: "todoist",
      integrationToolName: "add-tasks",
      integrationArgs: {
        content: "Follow up on lease packet",
        description: "From the property email",
        dueString: "tomorrow",
        projectId: "inbox",
        projectName: "Inbox",
      },
    };

    function runIntegration(
      action: Parameters<typeof runActionFunction>[0]["action"],
    ) {
      return runActionFunction({
        client: createMockEmailProvider(),
        email,
        action,
        emailAccount,
        executedRule: { id: "rule-1" } as never,
        logger,
      });
    }

    beforeEach(() => {
      mockIsIntegrationActionEnabledForUserId.mockResolvedValue(true);
      vi.mocked(prisma.mcpConnection.findFirst).mockResolvedValue({
        id: "connection-1",
      } as never);
      vi.mocked(callMcpTool).mockResolvedValue([]);
    });

    it("adds a Todoist task with the resolved args", async () => {
      const result = await runIntegration(integrationAction);

      expect(callMcpTool).toHaveBeenCalledWith({
        emailAccountId: "account-1",
        integration: "todoist",
        toolName: "add-tasks",
        args: {
          tasks: [
            {
              content: "Follow up on lease packet",
              description: "From the property email",
              dueString: "tomorrow",
              projectId: "inbox",
            },
          ],
        },
      });
      expect(result).toEqual({ success: true });
    });

    it("omits empty optional args (e.g. AI decided there is no due date)", async () => {
      await runIntegration({
        ...integrationAction,
        integrationArgs: { content: "Follow up", dueString: "  " },
      });

      expect(callMcpTool).toHaveBeenCalledWith(
        expect.objectContaining({
          args: { tasks: [{ content: "Follow up" }] },
        }),
      );
    });

    it("maps stored due-date options to the tool's wire format", async () => {
      await runIntegration({
        ...integrationAction,
        integrationArgs: {
          content: "Follow up",
          dueString: "in-7-days",
          projectId: "inbox",
          projectName: "Inbox",
        },
      });

      expect(callMcpTool).toHaveBeenCalledWith(
        expect.objectContaining({
          args: {
            tasks: [
              {
                content: "Follow up",
                dueString: "in 7 days",
                projectId: "inbox",
              },
            ],
          },
        }),
      );
    });

    it("sends a custom due date through unchanged", async () => {
      await runIntegration({
        ...integrationAction,
        integrationArgs: { content: "Follow up", dueString: "next Friday" },
      });

      expect(callMcpTool).toHaveBeenCalledWith(
        expect.objectContaining({
          args: {
            tasks: [{ content: "Follow up", dueString: "next Friday" }],
          },
        }),
      );
    });

    it("omits the due date when the AI option was never filled", async () => {
      await runIntegration({
        ...integrationAction,
        integrationArgs: { content: "Follow up", dueString: "ai" },
      });

      expect(callMcpTool).toHaveBeenCalledWith(
        expect.objectContaining({
          args: { tasks: [{ content: "Follow up" }] },
        }),
      );
    });

    it("never sends the display-only project name to the tool", async () => {
      await runIntegration({
        ...integrationAction,
        integrationArgs: {
          content: "Follow up",
          projectId: "6X7",
          projectName: "Work",
        },
      });

      expect(callMcpTool).toHaveBeenCalledWith(
        expect.objectContaining({
          args: { tasks: [{ content: "Follow up", projectId: "6X7" }] },
        }),
      );
    });

    it("skips when integration actions are disabled", async () => {
      mockIsIntegrationActionEnabledForUserId.mockResolvedValue(false);

      const result = await runIntegration(integrationAction);

      expect(callMcpTool).not.toHaveBeenCalled();
      expect(result).toEqual({
        skipped: true,
        reason: "INTEGRATION_ACTION_DISABLED",
      });
    });

    it("fails with a clear code when the integration is not connected", async () => {
      vi.mocked(prisma.mcpConnection.findFirst).mockResolvedValue(null);

      const result = await runIntegration(integrationAction);

      expect(callMcpTool).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        success: false,
        errorCode: "INTEGRATION_NOT_CONNECTED",
      });
    });

    it("fails when the action has no task content", async () => {
      const result = await runIntegration({
        ...integrationAction,
        integrationArgs: { description: "no content" },
      });

      expect(callMcpTool).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        success: false,
        errorCode: "MISSING_INTEGRATION_ARGS",
      });
    });

    it("rejects tools that are not registered write tools", async () => {
      const result = await runIntegration({
        ...integrationAction,
        integrationToolName: "delete-tasks",
      });

      expect(callMcpTool).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        success: false,
        errorCode: "UNSUPPORTED_INTEGRATION_TOOL",
      });
    });

    it("returns a structured failure when the tool call throws", async () => {
      vi.mocked(callMcpTool).mockRejectedValue(new Error("server unavailable"));

      const result = await runIntegration(integrationAction);

      expect(result).toMatchObject({
        success: false,
        errorCode: "INTEGRATION_CALL_FAILED",
        errorMessage: expect.stringContaining("server unavailable"),
      });
    });
  });
});

describe("runActionFunction approval gate", () => {
  const logger = createTestLogger();
  const emailAccount = {
    email: "user@example.com",
    id: "account-1",
    userId: "user-1",
  };
  const email = {
    id: "message-1",
    threadId: "thread-1",
    headers: {
      from: "Jane Doe <jane.doe@example.com>",
      to: "user@example.com",
      subject: "Invoice",
      date: "2026-01-01T12:00:00.000Z",
    },
    textPlain: "Private body text",
    snippet: "",
  } as ParsedMessage;
  const executedRule = {
    id: "executed-rule-1",
    ruleId: "rule-1",
    emailAccountId: "account-1",
  } as any;

  const gatedCases = [
    {
      action: {
        id: "action-1",
        type: ActionType.MOVE_FOLDER,
        folderId: "folder-1",
      },
      effect: (client: ReturnType<typeof createMockEmailProvider>) =>
        client.moveThreadToFolder,
    },
    {
      action: { id: "action-1", type: ActionType.MARK_SPAM },
      effect: (client: ReturnType<typeof createMockEmailProvider>) =>
        client.markSpam,
    },
    {
      action: { id: "action-1", type: ActionType.DELETE },
      effect: (client: ReturnType<typeof createMockEmailProvider>) =>
        client.trashThread,
    },
    {
      action: {
        id: "action-1",
        type: ActionType.CALL_WEBHOOK,
        url: "https://hooks.example.com/notify",
      },
      effect: () => callWebhook,
    },
    {
      action: {
        id: "action-1",
        type: ActionType.HOME_ASSISTANT,
        haIntegrationType: "webhook",
      },
      effect: () => executeHomeAssistantAction,
    },
    {
      action: {
        id: "action-1",
        type: ActionType.INTEGRATION,
        integrationName: "todoist",
        integrationToolName: "add-tasks",
        integrationArgs: { content: "Pay invoice" },
      },
      effect: () => callMcpTool,
    },
    {
      action: { id: "action-1", type: ActionType.CREATE_TASK },
      effect: () => executeCreateTaskAction,
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    mockEnv.deleteEmailActionEnabled = true;
    mockEnv.webhookActionEnabled = true;
    mockIsIntegrationActionEnabledForUserId.mockResolvedValue(true);
    vi.mocked(isApprovalGateRequired).mockReturnValue(true);
    vi.mocked(dharahilClient.runApprovalLoop).mockResolvedValue({
      action: "APPROVED",
    });
    vi.mocked(prisma.rule.findUnique).mockResolvedValue({
      name: "Invoices",
    } as any);
    vi.mocked(prisma.mcpConnection.findFirst).mockResolvedValue({
      id: "connection-1",
    } as any);
  });

  const run = (
    action: Parameters<typeof runActionFunction>[0]["action"],
    client = createMockEmailProvider(),
  ) =>
    runActionFunction({
      client,
      email,
      action,
      emailAccount,
      executedRule,
      logger,
    });

  describe.each(gatedCases)("$action.type", ({ action, effect }) => {
    it("runs after approval", async () => {
      const client = createMockEmailProvider();

      await run(action, client);

      expect(dharahilClient.runApprovalLoop).toHaveBeenCalledWith(
        expect.objectContaining({
          toolName: `rule_action_${action.type.toLowerCase()}`,
        }),
      );
      expect(effect(client)).toHaveBeenCalledOnce();
    });

    it("does not run when denied", async () => {
      vi.mocked(dharahilClient.runApprovalLoop).mockResolvedValue({
        action: "DENY",
      });
      const client = createMockEmailProvider();

      await expect(run(action, client)).rejects.toThrow(
        ApprovalNotGrantedError,
      );
      expect(effect(client)).not.toHaveBeenCalled();
    });

    it("runs without asking when the gate is off", async () => {
      vi.mocked(isApprovalGateRequired).mockReturnValue(false);
      const client = createMockEmailProvider();

      await run(action, client);

      expect(dharahilClient.runApprovalLoop).not.toHaveBeenCalled();
      expect(effect(client)).toHaveBeenCalledOnce();
    });
  });

  it("does not ask for archive or label", async () => {
    await run({ id: "action-1", type: ActionType.ARCHIVE });
    await run({ id: "action-2", type: ActionType.LABEL });

    expect(dharahilClient.runApprovalLoop).not.toHaveBeenCalled();
  });

  it("does not ask for a delete that is disabled", async () => {
    mockEnv.deleteEmailActionEnabled = false;

    await run({ id: "action-1", type: ActionType.DELETE });

    expect(dharahilClient.runApprovalLoop).not.toHaveBeenCalled();
  });

  it("does not ask for a webhook that is disabled", async () => {
    mockEnv.webhookActionEnabled = false;

    await run({
      id: "action-1",
      type: ActionType.CALL_WEBHOOK,
      url: "https://hooks.example.com/notify",
    });

    expect(dharahilClient.runApprovalLoop).not.toHaveBeenCalled();
    expect(callWebhook).not.toHaveBeenCalled();
  });

  it("does not ask for an integration that is disabled", async () => {
    mockIsIntegrationActionEnabledForUserId.mockResolvedValue(false);

    await run({ id: "action-1", type: ActionType.INTEGRATION });

    expect(dharahilClient.runApprovalLoop).not.toHaveBeenCalled();
    expect(callMcpTool).not.toHaveBeenCalled();
  });

  it("shows the folder name on the card, never the folder id", async () => {
    await run({
      id: "action-1",
      type: ActionType.MOVE_FOLDER,
      folderName: "Receipts",
      folderId: "folder-1",
    });
    await run({
      id: "action-2",
      type: ActionType.MOVE_FOLDER,
      folderId: "folder-1",
    });

    const [named, idOnly] = vi
      .mocked(dharahilClient.runApprovalLoop)
      .mock.calls.map(([request]) => request);
    expect(named.cardArgs?.folder).toBe("Receipts");
    expect(named.toolArgs.folder).toBe("Receipts");
    expect(idOnly.cardArgs).not.toHaveProperty("folder");
    expect(JSON.stringify([named, idOnly])).not.toContain("folder-1");
  });

  it("asks on the same card when the same action is rerun", async () => {
    const action = { id: "action-1", type: ActionType.CREATE_TASK };

    await run(action);
    await run(action);

    const keys = vi
      .mocked(dharahilClient.runApprovalLoop)
      .mock.calls.map(([request]) => request.context.idempotencyKey);
    expect(keys[0]).toMatch(/^rule_action-1_message-1_[0-9a-f]{16}$/);
    expect(keys[1]).toBe(keys[0]);
  });

  it("keys the run on the action and email, never on a timestamp", async () => {
    await run({ id: "action-1", type: ActionType.CREATE_TASK });

    const [request] = vi.mocked(dharahilClient.runApprovalLoop).mock.calls[0];
    expect(request.context.runId).toBe(emailAccount.id);
    expect(request.context.gateRunId).toBe("rule_action-1_message-1");
    expect(request.toolArgs.actionHash).toMatch(/^[0-9a-f]{16}$/);
  });

  it("changes the action hash when content off the card changes", async () => {
    const action = { id: "action-1", type: ActionType.CALL_WEBHOOK };

    await run({ ...action, url: "https://one.example.com/a" });
    await run({ ...action, url: "https://one.example.com/b" });

    const [first, second] = vi
      .mocked(dharahilClient.runApprovalLoop)
      .mock.calls.map(([request]) => request.toolArgs);
    expect(second.targetHost).toBe(first.targetHost);
    expect(second.actionHash).not.toBe(first.actionHash);
  });

  it("changes the action hash when the Home Assistant entity changes", async () => {
    const action = { id: "action-1", type: ActionType.HOME_ASSISTANT };

    await run({ ...action, haEntityId: "light.hall" });
    await run({ ...action, haEntityId: "lock.front_door" });

    const [first, second] = vi
      .mocked(dharahilClient.runApprovalLoop)
      .mock.calls.map(([request]) => request.toolArgs.actionHash);
    expect(second).not.toBe(first);
  });

  it("asks on a new card when the target host changes", async () => {
    const action = { id: "action-1", type: ActionType.CALL_WEBHOOK };

    await run({ ...action, url: "https://one.example.com/hook" });
    await run({ ...action, url: "https://two.example.com/hook" });

    const [first, second] = vi
      .mocked(dharahilClient.runApprovalLoop)
      .mock.calls.map(([request]) => request.context.idempotencyKey);
    expect(second).not.toBe(first);
  });

  it("keeps secrets, paths, addresses and body text off the webhook card", async () => {
    await run({
      id: "action-1",
      type: ActionType.CALL_WEBHOOK,
      url: "https://name:pass@hooks.example.com/private/path?token=secret",
    });

    const [request] = vi.mocked(dharahilClient.runApprovalLoop).mock.calls[0];
    expect(request.cardArgs).toEqual({
      rule: "Invoices",
      action: ActionType.CALL_WEBHOOK,
      sender: "ja***@example.com",
      subject: "Invoice",
      targetHost: "hooks.example.com",
    });
    expect(request.toolArgs.targetHost).toBe("hooks.example.com");
    expect(JSON.stringify(request)).not.toMatch(
      /private\/path|secret|pass|Private body/,
    );
  });
});
