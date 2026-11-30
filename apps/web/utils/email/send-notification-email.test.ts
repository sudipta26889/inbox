import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { env } from "@/env";
import { createEmailProvider } from "@/utils/email/provider";
import {
  requireSendApproval,
  type SendApproval,
  SendNotApprovedError,
} from "@/utils/mail/send-approval";
import { sendNotificationEmail } from "./send-notification-email";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));

const { memo, mockRunApprovalLoop, resend } = vi.hoisted(() => ({
  resend: { apiKey: undefined as string | undefined },
  memo: new Map<string, string>(),
  mockRunApprovalLoop: vi.fn(),
}));

vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  return {
    env: {
      ...original.env,
      get RESEND_API_KEY() {
        return resend.apiKey;
      },
      DHARAHIL_BASE_URL: "https://gateway.test",
      DHARAHIL_API_KEY: "key",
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
vi.mock("@/utils/dharahil/client", () => ({
  dharahilClient: {
    runApprovalLoop: mockRunApprovalLoop,
    shouldProceed: (decision: { action: string }) =>
      ["ALLOW", "APPROVED", "AUTO_ALLOWED"].includes(decision.action),
  },
}));

describe("sendNotificationEmail with an operation id", () => {
  // Stands in for the Gmail provider: its send runs the real gate with the
  // approval it was handed, as the production provider does.
  const sendEmailWithHtml = vi.fn(
    async (
      body: { to: string; subject: string; messageHtml: string },
      options?: { approval?: SendApproval },
    ) => {
      await requireSendApproval({
        operation: "send_email",
        emailAccountId: "account-1",
        to: body.to,
        subject: body.subject,
        bodyHtml: body.messageHtml,
        approval: options?.approval,
      });
    },
  );

  beforeEach(() => {
    vi.clearAllMocks();
    memo.clear();
    resend.apiKey = undefined;
    expect(env.RESEND_API_KEY).toBeUndefined();
    mockRunApprovalLoop.mockResolvedValue({ action: "APPROVED" });
    vi.mocked(createEmailProvider).mockResolvedValue({
      sendEmailWithHtml,
    } as never);
  });

  it("raises one approval card for one digest send", async () => {
    await sendNotificationEmail({
      emailAccountId: "account-1",
      userEmail: "user@example.com",
      provider: "google",
      subject: "Your digest",
      sendViaResend: vi.fn(),
      renderHtml: async () => "<p>Hello</p>",
      logger: createTestLogger(),
      operationId: "digest_abc",
      beforeSend: vi.fn(),
    });

    expect(mockRunApprovalLoop).toHaveBeenCalledTimes(1);
    expect(sendEmailWithHtml).toHaveBeenCalledTimes(1);
  });

  it("does not send from the mailbox after Resend's send was refused", async () => {
    resend.apiKey = "re_test";
    const refused = new SendNotApprovedError("denied", "REJECTED");

    await expect(
      sendNotificationEmail({
        emailAccountId: "account-1",
        userEmail: "user@example.com",
        provider: "google",
        subject: "Your digest",
        sendViaResend: vi.fn().mockRejectedValue(refused),
        renderHtml: async () => "<p>Hello</p>",
        logger: createTestLogger(),
      }),
    ).rejects.toBe(refused);

    expect(createEmailProvider).not.toHaveBeenCalled();
  });
});
