import { beforeEach, describe, expect, it, vi } from "vitest";
import { sendInvitationEmail } from "@inboxzero/transactional-email";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import { createEmailProvider } from "@/utils/email/provider";
import { sendOrganizationInvitation } from "./invitations";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock("@inboxzero/transactional-email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@inboxzero/transactional-email")>()),
  sendInvitationEmail: vi.fn(),
}));

const { memo, mockRunApprovalLoop, resend } = vi.hoisted(() => ({
  memo: new Map<string, string>(),
  mockRunApprovalLoop: vi.fn(),
  resend: { apiKey: undefined as string | undefined },
}));

vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  return {
    env: {
      ...original.env,
      get RESEND_API_KEY() {
        return resend.apiKey;
      },
      NEXT_PUBLIC_BASE_URL: "https://app.test",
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
      decision.action === "APPROVED",
  },
}));

describe("sendOrganizationInvitation", () => {
  const sendEmailWithHtml = vi.fn();
  const send = () =>
    sendOrganizationInvitation({
      email: "invitee@example.com",
      organizationName: "Acme",
      inviterName: "Inviter",
      invitationId: "inv_1",
      emailAccountId: "account-1",
      provider: "google",
      logger: createTestLogger(),
    });

  beforeEach(() => {
    vi.clearAllMocks();
    memo.clear();
    resend.apiKey = undefined;
    mockRunApprovalLoop.mockResolvedValue({ action: "APPROVED" });
    vi.mocked(createEmailProvider).mockResolvedValue({
      sendEmailWithHtml,
    } as never);
    mockInvitation({ status: "pending", expiresAt: inOneHour() });
  });

  it("sends through the inviter's mailbox after approval without a Resend key", async () => {
    await send();

    expect(sendInvitationEmail).not.toHaveBeenCalled();
    expect(createEmailProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "account-1",
        provider: "google",
      }),
    );
    const [card] = mockRunApprovalLoop.mock.calls[0];
    expect(card.context.runId).toBe("organization-invitation:inv_1");
    expect(card.toolArgs.body).toContain(
      "https://app.test/organizations/invitations/inv_1/accept",
    );
    expect(sendEmailWithHtml).toHaveBeenCalledWith(
      expect.objectContaining({ to: "invitee@example.com" }),
      expect.anything(),
    );
  });

  it("asks with the same idempotency key on a retry, so it joins the open card", async () => {
    mockRunApprovalLoop.mockResolvedValue({ action: "ERROR" });

    await expect(send()).rejects.toThrow();
    await expect(send()).rejects.toThrow();

    const [first, second] = mockRunApprovalLoop.mock.calls.map(
      ([card]) => card.context.idempotencyKey,
    );
    expect(second).toBe(first);
    expect(sendEmailWithHtml).not.toHaveBeenCalled();
  });

  it.each([
    ["was cancelled", null],
    ["was already accepted", { status: "accepted", expiresAt: inOneHour() }],
    ["has expired", { status: "pending", expiresAt: new Date(0) }],
  ])("does not send an approved invitation that %s", async (_, invitation) => {
    mockInvitation(invitation);

    await expect(send()).rejects.toThrow("no longer open");

    expect(mockRunApprovalLoop).toHaveBeenCalledTimes(1);
    expect(sendEmailWithHtml).not.toHaveBeenCalled();
  });

  it("uses Resend when a key is set", async () => {
    resend.apiKey = "re_test";

    await send();

    expect(sendInvitationEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: "invitee@example.com" }),
    );
    expect(createEmailProvider).not.toHaveBeenCalled();
  });
});

function mockInvitation(
  invitation: { status: string; expiresAt: Date } | null,
) {
  prisma.invitation.findUnique.mockResolvedValue(invitation as never);
}

function inOneHour() {
  return new Date(Date.now() + 1000 * 60 * 60);
}
